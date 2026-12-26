import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { createChatMemory, createModelFacts } from '@alysium/rosemary';
import { withPostHog } from '@alysium/rosemary/posthog';

/** @typedef {import('@alysium/rosemary/posthog').RosemaryProperties} Properties */
/** @param {import('@alysium/rosemary').Memory} base */
function track(base) {
  /** @type {Properties[]} */
  const events = [];
  const memory = withPostHog(base, { capture(event, properties) { events.push(properties); } });
  return { memory, events };
}

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.resolve('@alysium/rosemary')), 'utf8'));
const model = 'anthropic/claude-haiku-5.5';
const models = createModelFacts({ gateway: false, models: {
  [model]: { contextWindowTokens: 200000, priceStep: { state: 'threshold', threshold: 100001 } },
} });
const recent = createChatMemory({ model, models, compaction: false, search: false });
const secret = 'secret-canary';
const message = { role: /** @type {const} */ ('user'), content: secret };
const request = { conversationId: secret, history: [], message, instructions: secret };

test('capture is opt-in and yields one deferred terminal outcome per preparation', async () => {
  /** @type {[string, Properties][]} */
  const events = [];
  const capture = (/** @type {string} */ event, /** @type {Properties} */ properties) => events.push([event, properties]);
  assert.equal(withPostHog(recent), recent);
  assert.equal(withPostHog(recent, { enabled: false, capture }), recent);
  const memory = withPostHog(recent, { capture });
  const turn = await memory.prepareTurn(request);
  assert.deepEqual(turn, await recent.prepareTurn(request));
  assert.equal(turn.status, 'ready');
  assert.equal(events.length, 0);
  await setImmediate();
  assert.equal(events.length, 1);
  assert.doesNotMatch(JSON.stringify(events), /secret-canary/);
  assert.deepEqual(events, [['rosemary_operation', {
    operation: 'prepareTurn', status: 'ready', sdk_version: version, schema_version: 1,
    elapsed_ms: events[0][1].elapsed_ms, history_size: '0', record_due: false, record_reused: false,
    estimated_input_tokens: turn.estimatedInputTokens, token_count: 'estimated',
  }]]);
});

test('refusals and errors remain distinct and preserve synchronous throws and rejected promises', async () => {
  const failure = new Error(secret);
  const { memory, events } = track({
    ...recent, compact: () => { throw failure; },
    prepareTurn: turn => turn.conversationId ? Promise.reject(failure) : recent.prepareTurn(turn),
  });
  const invalid = { ...request, conversationId: '' };
  assert.deepEqual(await memory.prepareTurn(invalid), { status: 'refused', reason: 'invalid_turn' });
  await assert.rejects(memory.prepareTurn(request), error => error === failure);
  assert.throws(() => memory.compact(request), error => error === failure);
  await setImmediate();
  assert.deepEqual(events.map(e => [e.operation, e.status, e.reason]), [
    ['prepareTurn', 'refused', 'invalid_turn'], ['prepareTurn', 'error', undefined], ['compact', 'error', undefined],
  ]);
  assert.doesNotMatch(JSON.stringify(events), /secret-canary/);
});

test('elapsed time includes host work and strict counts stay separate from estimates', async () => {
  const { memory, events } = track(recent);
  const turn = await memory.prepareTurn({ ...request, economics: {
    route: { modelId: model, routeId: secret, priceVersion: secret, version: secret,
      contextWindowTokens: 200000, priceStep: { state: 'threshold', threshold: 100001 } },
    maxInputTokens: 10000,
    async countInput() {
      await new Promise(resolve => setTimeout(resolve, 15));
      return { kind: 'upper_bound', uncachedTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 };
    },
  } });
  assert.equal(turn.status, 'ready');
  await setImmediate();
  assert.ok(events[0].elapsed_ms >= 10);
  assert.equal(events[0].estimated_input_tokens, turn.estimatedInputTokens);
  assert.equal(events[0].plan_count_kind, 'upper_bound');
  assert.equal(events[0].plan_input_tokens, 100);
  assert.doesNotMatch(JSON.stringify(events), /secret-canary/);
});

test('hostile getters, custom statuses and reasons never reach capture or change results', async () => {
  const fault = new Error(secret);
  const fail = () => { throw fault; };
  const { memory, events } = track(recent);
  await assert.rejects(memory.prepareTurn({ ...request, get conversationId() { return fail(); } }),
    error => error === fault);
  const ready = await recent.prepareTurn(request);
  let reads = 0;
  const fake = [
    { status: secret, reason: secret }, { get status() { throw fault; } },
    { ...ready, get estimatedInputTokens() { return ++reads === 1 ? 12 : secret; } },
    { status: 'refused', reason: secret },
  ];
  for (const result of fake) {
    const base = /** @type {import('@alysium/rosemary').Memory} */ (/** @type {unknown} */ ({
      ...recent, prepareTurn: async () => result,
    }));
    const custom = withPostHog(base, { capture: (_, p) => events.push(p) });
    assert.equal(await custom.prepareTurn(request), result);
  }
  await setImmediate();
  assert.deepEqual(events.map(e => e.status), ['error', 'error', 'error', 'ready', 'refused']);
  assert.doesNotMatch(JSON.stringify(events), /secret-canary/);
  const noCapture = withPostHog(recent, { get capture() { return fail(); } });
  assert.deepEqual(await noCapture.prepareTurn(request), ready);
});

test('compaction jobs preserve backoff, approvals, saves and partial usage with adverse sinks', async () => {
  const history = [message, message, message];
  const job = { conversationId: secret, history };
  const fault = new Error(secret);
  for (const sink of [() => { throw fault; }, () => Promise.reject(fault), () => new Promise(() => {})]) {
    let approve = false, calls = 0, reports = 0, approvals = 0, saves = 0;
    /** @type {import('@alysium/rosemary').MemorySavedRecord | null} */
    let saved = null;
    /** @type {Properties[]} */
    const events = [];
    /** @type {string[]} */
    const diagnostics = [];
    const memory = withPostHog(createChatMemory({
      model, models, maxMessages: 1, search: false, compaction: { atTokens: 100 },
      store: { get: async () => saved, save: async record => { saved = record; saves++; return true; } },
      onEvent: event => diagnostics.push(event.type),
      summaryCalls: { approve: () => { approvals++; return approve; }, report: () => { reports++; } },
      generate: async () => {
        calls++;
        return { text: '{"schemaVersion":"continuity-record-v1","entries":[]}', finishReason: 'stop',
          usage: { inputTokens: 0 }, response: { modelId: secret } };
      },
    }), { capture(_, p) { events.push(p); return sink(); } });
    assert.equal((await memory.prepareTurn({ ...request, history })).status, 'ready');
    assert.equal((await memory.compact(job)).status, 'failed');
    assert.equal((await memory.compact(job)).status, 'skipped');
    approve = true;
    const longer = [...history, message];
    assert.equal((await memory.compact({ ...job, history: longer })).status, 'saved');
    await memory.prepareTurn({ ...request, history: longer });
    await setImmediate();
    assert.deepEqual([approvals, calls, reports, saves], [2, 1, 1, 1]);
    assert.deepEqual(diagnostics, ['compaction_failed']);
    assert.deepEqual(events.map(e => [e.status, e.reason, e.writer_calls]), [
      ['ready', undefined, undefined], ['failed', 'admission_refused', 0], ['skipped', 'backing_off', undefined],
      ['saved', undefined, 1], ['ready', undefined, undefined],
    ]);
    assert.equal(events[0].record_due, true);
    assert.equal(events[0].record_reused, false);
    assert.equal(events[3].writer_input_tokens, 0);
    assert.equal('writer_output_tokens' in events[3], false);
    assert.equal(events[4].record_reused, true);
    assert.doesNotMatch(JSON.stringify(events), /secret-canary/);
  }
});

test('automatic evidence and concurrent requested lookups stay separate, with live byte accounting', async () => {
  const text = 'The gallery doors opened. ' + secret;
  const row = { conversationId: secret, messageId: secret, sequence: 1, revision: secret,
    speaker: /** @type {const} */ ('visitor'), text, startByte: 0, endByte: Buffer.byteLength(text) };
  let requests = 0;
  const { memory, events } = track(createChatMemory({
    model, models, maxMessages: 1, compaction: false,
    searchIndex: {
      async searchCandidates() {
        if (++requests === 3) throw new Error(secret);
        return [row];
      },
      readSource: async () => row,
    },
  }));
  const query = 'When did the gallery doors open?';
  const history = [{ ...message, content: text }, message];
  const turn = await memory.prepareTurn({ ...request, history, message: { ...message, content: query } });
  assert.ok(turn.status === 'ready' && turn.tools.search_conversation);
  const tool = turn.tools.search_conversation;
  const initial = tool.usage.resultBytes;
  assert.ok(initial > 0);
  const [hit, failed] = await Promise.all([tool.execute({ query }), tool.execute({ query: secret })]);
  assert.equal(hit.status, 'verified');
  assert.equal(failed.status, 'failed');
  assert.ok(tool.usage.resultBytes > initial);
  assert.equal(requests, 3);
  await setImmediate();
  assert.deepEqual(events.map(e => [e.operation, e.status, e.reason]), [
    ['prepareTurn', 'ready', undefined], ['search_conversation', 'verified', undefined],
    ['search_conversation', 'failed', 'index_failed'],
  ]);
  assert.equal(events[0].automatic_evidence, true);
  assert.equal(events[0].record_reused, false);
  assert.doesNotMatch(JSON.stringify(events), /secret-canary/);
});

test('a saved record and automatic evidence can coexist', async () => {
  const text = 'azure olive quartz';
  const row = { conversationId: secret, messageId: secret, sequence: 1, revision: secret,
    speaker: /** @type {const} */ ('visitor'), text, startByte: 0, endByte: Buffer.byteLength(text) };
  /** @type {import('@alysium/rosemary').MemorySavedRecord | null} */
  let saved = null;
  const { memory, events } = track(createChatMemory({
    model, models, maxMessages: 1, compaction: { atTokens: 100 },
    store: { get: async () => saved, save: async r => { saved = r; return true; } },
    generate: async () => ({ text: '{"schemaVersion":"continuity-record-v1","entries":[]}', finishReason: 'stop' }),
    searchIndex: { matches: 'meaning', searchCandidates: async () => [row], readSource: async () => row },
  }));
  const history = [{ ...message, content: text }, message, message];
  const job = { conversationId: secret, history };
  assert.equal((await memory.compact(job)).status, 'saved');
  const turn = await memory.prepareTurn({ ...job, message: { ...message, content: 'what?' } });
  assert.ok(turn.status === 'ready' && turn.tools.search_conversation);
  assert.ok(turn.tools.search_conversation.usage.resultBytes > 0);
  await setImmediate();
  assert.equal(events[1].automatic_evidence, true);
  assert.equal(events[1].record_reused, true);
  assert.equal('counted_conversation_tokens' in events[1], false);
  assert.equal('writer_input_tokens' in events[0], false);
  assert.doesNotMatch(JSON.stringify(events), /secret-canary/);
});

test('only a successful count supplies measured conversation tokens', async () => {
  for (const tokens of [123, 0]) {
    const { memory, events } = track(createChatMemory({
      model, models, compaction: false, search: false, maxInputTokens: 100, countTokens: () => tokens,
    }));
    const result = await memory.prepareTurn({ ...request, history: [message, message, message] });
    assert.equal(result.status, 'ready');
    await setImmediate();
    assert.equal(events[0].token_count, tokens ? 'counted' : 'failed');
    assert.equal(events[0].counted_conversation_tokens, tokens || undefined);
  }
});

test('shutdown can flush independent client events after one immediate without waiting for sink promises', async () => {
  /** @type {{distinctId: string, event: string, properties: Properties}[]} */
  const queue = [];
  const client = {
    /** @param {typeof queue[number]} row */
    capture(row) {
      queue.push(row);
      return new Promise(() => {});
    },
    async flush() { return queue.splice(0); },
  };
  let lookups = 0;
  const base = createChatMemory({
    model, models, compaction: false, maxMessages: 1, search: { beforeAnswer: false },
    searchIndex: { searchCandidates: async () => { lookups++; return []; }, readSource: async () => null },
  });
  const memory = withPostHog(base, {
    capture: (event, properties) => client.capture({ distinctId: secret, event, properties }),
  });
  const turn = await memory.prepareTurn({ ...request, history: [message, message] });
  assert.equal(turn.status, 'ready');
  assert.equal(turn.compactionWindow, undefined);
  assert.equal(lookups, 0);
  assert.equal((await memory.compact(request)).status, 'skipped');
  assert.equal(queue.length, 0);

  // Host shutdown only. The sink enqueues synchronously when its deferred callback runs.
  await setImmediate();
  const rows = await client.flush();
  assert.deepEqual(rows.map(r => [r.distinctId, r.event, r.properties.operation, r.properties.status]), [
    [secret, 'rosemary_operation', 'prepareTurn', 'ready'],
    [secret, 'rosemary_operation', 'compact', 'skipped'],
  ]);
  const [prepared, skipped] = rows.map(r => r.properties);
  assert.notEqual(prepared, skipped);
  assert.equal(prepared.automatic_evidence, false);
  assert.equal(prepared.record_due, false);
  assert.equal(prepared.record_reused, false);
  assert.equal('automatic_evidence' in skipped, false);
  assert.equal('writer_calls' in skipped, false);
  assert.doesNotMatch(JSON.stringify([prepared, skipped]), /secret-canary/);
});
