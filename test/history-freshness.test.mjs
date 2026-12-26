import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { createChatMemory, createModelFacts, testRecordStore } from '@alysium/rosemary';

const conversationId = 'history-test';
const models = createModelFacts({ refreshMs: false });
const options = { model: 'anthropic/claude-haiku-5.5', models, search: /** @type {const} */ (false), maxMessages: 1 };
const secret = 'Send the parcel to 東京 🌸.';
const history = [
  { role: /** @type {const} */ ('user'), content: secret },
  { role: /** @type {const} */ ('assistant'), content: 'Understood.' },
  { role: /** @type {const} */ ('user'), content: 'Next step?' },
];
const message = { role: /** @type {const} */ ('user'), content: 'Continue.' };

/** @type {import('@alysium/rosemary').MemoryGenerate} */
const generate = async ({ prompt }) => {
  const { source } = JSON.parse(prompt).units[0];
  const citation = { sourceId: source.id, speaker: source.speaker, quote: source.text, startByte: 0, endByte: Buffer.byteLength(source.text) };
  const entries = [{ category: 'goal', claim: { text: source.text, citations: [citation] } }];
  return { finishReason: 'stop', text: JSON.stringify({ schemaVersion: 'continuity-record-v1', entries }) };
};

function appendOnly() {
  /** @type {import('@alysium/rosemary').MemorySavedRecord | null} */
  let saved = null;
  /** @type {import('@alysium/rosemary').MemoryRecordStore} */
  const store = {
    get: async () => saved,
    async save({ expectedCoveredThrough, coveredThrough, record }) {
      if (expectedCoveredThrough !== (saved?.coveredThrough ?? 0)) return false;
      saved = { coveredThrough, record };
      return true;
    },
  };
  return store;
}

test('a same-length redaction leaves out the notes, even in a new memory over the same store', async () => {
  const store = appendOnly();
  const result = await createChatMemory({ ...options, store, generate }).compact({ conversationId, history });
  assert.ok(result.status === 'saved' && result.coveredThrough === 2);
  /** @type {import('@alysium/rosemary').MemoryEvent[]} */
  const events = [];
  const memory = createChatMemory({ ...options, store, generate, onEvent: event => events.push(event) });
  const edited = [{ ...history[0], content: 'Redacted.' }, ...history.slice(1)];
  const turn = await memory.prepareTurn({ conversationId, history: edited, message });
  assert.ok(turn.status === 'ready');
  assert.deepEqual(turn.messages, [edited[2], message]);
  assert.deepEqual(events, [{ type: 'record_unused', conversationId, reason: 'checkpoint_stale' }]);
  const continued = await memory.prepareTurn({ conversationId, history: [...history, message], message });
  assert.ok(continued.status === 'ready' && String(continued.messages[0].content).includes(secret));
});

test('a conflicting snapshot cannot extend, overwrite or suppress a matching record', async () => {
  const store = appendOnly();
  const memory = createChatMemory({ ...options, store, generate });
  assert.equal((await memory.compact({ conversationId, history })).status, 'saved');
  const original = await store.get(conversationId);
  const prompts = [];
  const other = createChatMemory({ ...options, store, generate: request => { prompts.push(request.prompt); return generate(request); } });
  for (const branch of [
    { conversationId, history: [history[1], { ...history[0], content: 'Replacement' }, history[2]] },
    { conversationId, history: [history[0], { ...history[1], content: 'Regenerated' }, history[2]] },
    { conversationId, history: [history[0], { ...history[1], role: /** @type {const} */ ('user') }, history[2]] },
    { conversationId: 'fork', history },
  ]) {
    const turn = await other.prepareTurn({ ...branch, message });
    assert.ok(turn.status === 'ready');
    assert.deepEqual(turn.messages, [history[2], message]);
    assert.deepEqual(await other.compact({ ...branch, history: [...branch.history, message] }), { status: 'stale' });
  }
  assert.equal(prompts.length, 0);
  assert.deepEqual(await store.get(conversationId), original);
  assert.equal((await memory.compact({ conversationId, history: [...history, message] })).status, 'saved');
});

test('a pending writer cannot bind an old reply to an in-place edit', async () => {
  const store = appendOnly();
  const changing = structuredClone(history);
  const memory = createChatMemory({ ...options, store, generate: request => {
    changing[0].content = 'Redacted.';
    return generate(request);
  } });
  assert.deepEqual(await memory.compact({ conversationId, history: changing }), { status: 'stale' });
  assert.equal(await store.get(conversationId), null);
});

test('a history cut while its job starts is stale, with nothing called or saved', async () => {
  const store = appendOnly();
  const changing = structuredClone(history);
  const memory = createChatMemory({ ...options, store: { ...store, get: async id => { changing.length = 1; return store.get(id); } },
    generate: async () => assert.fail('no call') });
  assert.deepEqual(await memory.compact({ conversationId, history: changing }), { status: 'stale' });
  assert.equal(await store.get(conversationId), null);
});

function editable(checkRevision = true) {
  let revision = 1;
  let authorized = true;
  let records = appendOnly();
  /** @type {import('@alysium/rosemary').MemoryRecordStore} */
  const store = {
    getHistoryRevision: async () => authorized ? String(revision) : null,
    get: async id => authorized ? records.get(id) : null,
    async save(request) {
      if (!authorized || (checkRevision && request.expectedHistoryRevision !== String(revision))) return false;
      return records.save(request);
    },
  };
  return {
    conversationId, store,
    revise() { revision++; records = appendOnly(); },
    revoke() { authorized = false; },
  };
}

test('an edit and a rollback both fence old jobs, even when the count returns to zero', async () => {
  const host = editable();
  const memory = createChatMemory({ ...options, store: host.store, generate });
  const first = { conversationId, history, historyRevision: '1' };
  assert.equal((await memory.compact(first)).status, 'saved');
  const saved = await host.store.get(conversationId);
  host.revise();
  host.revise();
  assert.deepEqual(await memory.compact(first), { status: 'stale' });
  assert.equal((await memory.prepareTurn({ ...first, message })).status, 'refused');
  assert.equal((await memory.compact({ conversationId, history })).status, 'failed');
  assert.equal((await memory.prepareTurn({ conversationId, history, message })).status, 'refused');
  const current = { ...first, historyRevision: '3' };
  const delayed = createChatMemory({ ...options, store: { ...host.store, get: async () => saved }, generate });
  const turn = await delayed.prepareTurn({ ...current, message });
  assert.ok(turn.status === 'ready');
  assert.deepEqual(turn.messages, [history[2], message]);
  assert.equal((await memory.compact(current)).status, 'saved');
  const resumed = await memory.prepareTurn({ ...current, message });
  assert.ok(resumed.status === 'ready' && String(resumed.messages[0].content).includes(secret));
});

test('the store kit catches count-only writes on an editable chat', async () => {
  await testRecordStore(() => editable());
  await assert.rejects(testRecordStore(() => editable(false)), /rule 1.*revision/i);
});

test('a writer from another Node process cannot replace a later save from the same base', { timeout: 20_000 }, async t => {
  const host = editable();
  const job = { conversationId, history, historyRevision: '1' };
  const child = fork(new URL('./fixtures/history-worker.mjs', import.meta.url), { execArgv: [] });
  t.after(() => { if (child.connected) child.kill(); });
  child.send(job);
  const [pending] = await once(child, 'message');
  assert.equal(pending.expectedHistoryRevision, '1');
  assert.equal(pending.expectedCoveredThrough, 0);
  const current = createChatMemory({ ...options, store: host.store, generate });
  const won = await current.compact({ ...job, history: [...history, message] });
  assert.ok(won.status === 'saved' && won.coveredThrough === 3);
  const saved = await host.store.get(conversationId);
  child.send(await host.store.save(pending));
  const [result] = await once(child, 'message');
  assert.deepEqual(result, { status: 'stale' });
  assert.deepEqual(await host.store.get(conversationId), saved);
});

test('revoking or revising during save wins even if a new record reaches the same count', async () => {
  const job = { conversationId, history, historyRevision: '1' };
  for (const change of ['revoke', 'edit']) {
    const host = editable();
    const current = createChatMemory({ ...options, store: host.store, generate });
    assert.equal((await current.compact(job)).status, 'saved');
    const old = createChatMemory({ ...options, generate, store: {
      ...host.store,
      async save(request) {
        if (change === 'revoke') host.revoke();
        else {
          host.revise();
          // A separate process can take over after the original lease expires.
          const replacement = createChatMemory({ ...options, store: host.store, generate,
            lock: { reserve: async () => 'replacement', release: async () => {} } });
          const edited = [{ ...history[0], content: 'New destination.' }, ...history.slice(1)];
          await replacement.compact({ conversationId, historyRevision: '2', history: edited });
        }
        return host.store.save(request);
      },
    } });
    assert.deepEqual(await old.compact({ ...job, history: [...history, message] }), { status: 'stale' });
    const after = await host.store.get(conversationId);
    if (change === 'revoke') assert.equal(after, null);
    else {
      assert.equal(after?.coveredThrough, 2);
      assert.ok(after?.record.includes('New destination.') && !after.record.includes(secret));
    }
  }
});

test('an edit while counting or approving cannot return the old turn or dispatch a summary', async () => {
  const job = { conversationId, history, historyRevision: '1' };
  const host = editable();
  let calls = 0;
  const memory = createChatMemory({ ...options, store: host.store, maxInputTokens: 600, compaction: { atPercent: 60 }, generate,
    countTokens: () => { host.revise(); return 100; } });
  assert.equal((await memory.compact(job)).status, 'saved');
  const longer = [...history, { ...message, content: 'Continue. '.repeat(50) }, message];
  assert.deepEqual(await memory.prepareTurn({ ...job, history: longer, message }), { status: 'refused', reason: 'invalid_turn' });
  const waiting = createChatMemory({ ...options, store: host.store,
    generate: request => { calls++; return generate(request); },
    summaryCalls: { approve: () => { host.revise(); return true; }, report: () => {} },
  });
  assert.deepEqual(await waiting.compact({ ...job, historyRevision: '2' }), { status: 'stale' });
  assert.equal(calls, 0);
});

test('a delayed stale load never reaches an external token counter', async () => {
  const host = editable();
  const job = { conversationId, history, historyRevision: '1' };
  const writer = createChatMemory({ ...options, store: host.store, generate });
  assert.equal((await writer.compact(job)).status, 'saved');
  let calls = 0;
  const memory = createChatMemory({ ...options, generate, maxInputTokens: 600, store: {
    ...host.store, async get(id) {
      const old = await host.store.get(id);
      host.revise();
      return old;
    },
  }, countTokens: () => { calls++; return 100; } });
  const longer = [...history, { ...message, content: 'Continue. '.repeat(50) }, message];
  const turn = await memory.prepareTurn({ ...job, history: longer, message });
  assert.equal(turn.status, 'refused');
  assert.equal(calls, 0);
});

test('a failed old job cannot delay recovery of the new revision at the same length', async () => {
  const host = editable();
  let fail = true;
  const memory = createChatMemory({ ...options, store: host.store, generate: async request => {
    if (fail) throw Error('offline');
    return generate(request);
  } });
  const job = { conversationId, history, historyRevision: '1' };
  assert.equal((await memory.compact(job)).status, 'failed');
  fail = false;
  host.revise();
  assert.equal((await memory.compact({ ...job, historyRevision: '2' })).status, 'saved');
});

test('legacy records are never sent or carried, and migration must advance the stored count', async () => {
  const store = appendOnly();
  const memory = createChatMemory({ ...options, store, generate });
  const job = { conversationId, history };
  assert.equal((await memory.compact(job)).status, 'saved');
  const prior = await store.get(conversationId) ?? assert.fail('record missing');
  const legacy = JSON.parse(prior.record);
  delete legacy.historySha256;
  const migrated = appendOnly();
  await migrated.save({ conversationId, expectedCoveredThrough: 0, coveredThrough: 2, record: JSON.stringify(legacy) });
  const edited = [{ ...history[0], content: 'New destination.' }, ...history.slice(1)];
  /** @type {string[]} */
  const prompts = [];
  const next = createChatMemory({ ...options, store: migrated, generate: request => { prompts.push(request.prompt); return generate(request); } });
  const turn = await next.prepareTurn({ conversationId, history: edited, message });
  assert.ok(turn.status === 'ready');
  assert.deepEqual(turn.messages, [edited[2], message]);
  assert.deepEqual(await next.compact({ conversationId, history: edited }), { status: 'stale' });
  assert.equal((await next.compact({ conversationId, history: [...edited, message] })).status, 'saved');
  assert.ok(!JSON.stringify(prompts).includes(secret));
  assert.ok((await migrated.get(conversationId))?.record.includes('New destination.'));
});

test('a changed tool result, same-size binary replacement or swapped record fails the prefix check', async () => {
  const store = appendOnly();
  const memory = createChatMemory({ ...options, store, generate });
  const source = [history[0], {
    role: /** @type {const} */ ('tool'),
    content: [{ type: 'tool-result', output: '東京', data: new Uint8Array([10, 11]).buffer }],
  }, history[2]];
  assert.equal((await memory.compact({ conversationId, history: source })).status, 'saved');
  const original = await store.get(conversationId) ?? assert.fail('record missing');
  const unchanged = await memory.prepareTurn({ conversationId, history: structuredClone(source), message });
  assert.ok(unchanged.status === 'ready' && String(unchanged.messages[0].content).includes(secret));
  for (const replacement of [
    { output: '京都', data: new Uint8Array([10, 11]).buffer },
    { output: '東京', data: new Uint8Array([10, 12]).buffer },
  ]) {
    const changed = [source[0], { ...source[1], content: [{ type: 'tool-result', ...replacement }] }, source[2]];
    const turn = await memory.prepareTurn({ conversationId, history: changed, message });
    assert.ok(turn.status === 'ready');
    assert.deepEqual(turn.messages, [source[2], message]);
  }
  const swapped = createChatMemory({ ...options, generate, store: {
    ...store, get: async () => ({ ...original, record: original.record.replace(secret, 'Outdated.') }),
  } });
  const turn = await swapped.prepareTurn({ conversationId, history: source, message });
  assert.ok(turn.status === 'ready');
  assert.deepEqual(turn.messages, [source[2], message]);
});
