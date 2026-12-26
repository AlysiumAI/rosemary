import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openLedger } from '../examples/spending/ledger.mjs';
import { test } from 'node:test';
import { createChatMemory, createModelFacts } from '@alysium/rosemary';
import { answerWithSearch } from '@alysium/rosemary/anthropic';

const model = 'anthropic/claude-haiku-5.5';
const route = /** @type {const} */ ({ routeId: 'local', modelId: 'claude-haiku-5-5', version: '1', priceVersion: '1',
  contextWindowTokens: 200_000, priceStep: { state: 'none_published' } });
const message = /** @type {const} */ ({ role: 'user', content: 'Which shade was on the work order?' });
const text = /** @param {string} text */ text => ({ type: 'text', text });
const call = { type: 'tool_use', name: 'search_conversation', id: 's1', input: { query: 'work order' } };
const batch = { stop_reason: 'tool_use', content: [{ type: 'thinking', thinking: 'Look up', signature: 'signed' }, call] };
const blank = { stop_reason: 'end_turn', content: [] };
const answer = { stop_reason: 'end_turn', content: [text('Sea'), text('foam')] };

/** @param {unknown[]} replies @param {string} [lookup] */
async function host(replies, lookup) {
  const source = { conversationId: 'sale', messageId: 'm1', sequence: 1, revision: 'v1',
    speaker: /** @type {const} */ ('visitor'), text: 'Seafoam', startByte: 0, endByte: 7 };
  const searches = /** @type {string[]} */ ([]);
  const memory = createChatMemory({ model, models: createModelFacts({ refreshMs: false }), compaction: false,
    searchIndex: {
      async searchCandidates({ query }) { searches.push(query);
        if (lookup === 'failed') throw new Error('offline');
        return lookup === 'unavailable' ? [] : [source]; },
      async readSource() { return source; },
    } });
  const turn = await memory.prepareTurn({ conversationId: 'sale', history: [], message });
  assert.equal(turn.status, 'ready');
  const posts = /** @type {any[]} */ ([]);
  const events = /** @type {string[]} */ ([]);
  /** @type {import('@alysium/rosemary/anthropic').SearchAnswerOptions} */
  const options = {
    turn, maxOutputTokens: 256, instructions: 'Answer briefly.', url: 'https://local.invalid/v1/messages',
    policy: { route }, spend: { accountId: 'shop', conversationId: 'sale', deliveryId: 'one',
      ledger: { apply(quote, event) { events.push(quote.attemptId + '/' + event.type); return 'accepted'; } } },
    verify: ({ requestId }) => ({ requestId, route, singleAttempt: true, maxOutputTokens: 256,
      count: { kind: 'upper_bound', uncachedTokens: 5000, cacheReadTokens: 0, cacheWriteTokens: 0 }, maxUnits: 20 }),
    readUsage: () => ({ status: 'measured', units: 3 }),
    async sendOnce(url, init) {
      posts.push(JSON.parse(init.body));
      return Response.json({ id: 'msg-' + posts.length, model: route.modelId, type: 'message', role: 'assistant',
        usage: { input_tokens: 42, output_tokens: 5 }, .../** @type {object} */ (replies.shift()) });
    },
  };
  return { options, searches, posts, events };
}

test('direct Messages preserves the initial empty answer and only appends a funded visible completion', async () => {
  for (const enabled of [false, true]) {
    const { options, posts, searches } = await host([batch, blank, answer]);
    const result = await answerWithSearch({ ...options, authorizeContinuation: enabled ? () => true : undefined });
    assert.equal(posts.length, enabled ? 3 : 2);
    assert.deepEqual(searches, ['work order']);
    assert.equal(result.attempts[1].outcome, 'empty');
    assert.equal(result.status, enabled ? 'delivered' : 'undelivered');
    const search = options.turn.tools.search_conversation;
    assert.ok(search);
    const found = posts[1].messages.at(-1).content[0].content;
    assert.equal(JSON.parse(found).passages[0].text, 'Seafoam');
    const wire = {
      model: route.modelId, max_tokens: 256, system: 'Answer briefly.',
      thinking: { type: 'adaptive' }, output_config: { effort: 'low' },
      messages: [message, { role: 'assistant', content: batch.content },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 's1', content: found }] }],
      tools: [{ name: call.name, description: search.description,
        input_schema: search.inputSchema['~standard'].jsonSchema.input({ target: 'draft-07' }) }],
      tool_choice: { type: 'none' },
    };
    assert.deepEqual(posts[1], wire);
    if (result.status === 'undelivered') {
      assert.equal(result.reason, 'empty');
      assert.ok(!('messages' in result));
      continue;
    }
    assert.equal(result.text, 'Seafoam');
    assert.doesNotMatch(JSON.stringify(result.messages), /signed|original question now/);
    assert.deepEqual(posts[2].messages.slice(0, -1), wire.messages);
    assert.equal(posts[2].messages.at(-1).role, 'user');
    assert.equal(typeof posts[2].messages.at(-1).content, 'string');
    assert.deepEqual(posts[2].tools, posts[1].tools);
    assert.deepEqual(posts[2].tool_choice, { type: 'none' });
    assert.deepEqual(result.attempts.map(a => a.usage), Array(3).fill({ status: 'measured', units: 3 }));
  }
});

test('only an exact native empty follow-up can continue, and only once', async () => {
  for (const [reply, reason] of /** @type {const} */ ([
    [{ ...answer, stop_reason: 'refusal' }, 'refusal'],
    [{ ...answer, stop_reason: 'max_tokens' }, 'max_tokens'],
    [{ ...answer, stop_reason: 'pause_turn' }, 'pause_turn'],
    [{ ...blank, stop_reason: 'stop_sequence' }, 'empty'],
    [{ ...blank, content: undefined }, 'invalid_response'],
    [{ ...blank, content: [text(' ')] }, 'empty'],
    [{ ...blank, content: [text('')] }, 'empty'],
    [{ ...blank, content: [{ type: 'thinking', thinking: 'partial', signature: 'signed' }] }, 'empty'],
    [{ ...blank, content: [text('partial'), call] }, 'unexpected_block'],
    [{ ...blank, content: [text('partial'), { type: 'server_tool_use' }] }, 'unexpected_block'],
    [batch, 'tool_use'],
  ])) {
    const { options, posts, searches } = await host([batch, reply, answer]);
    const result = await answerWithSearch({ ...options, authorizeContinuation: () => true });
    assert.equal(result.status, 'undelivered');
    assert.equal(result.reason, reason);
    assert.equal(posts.length, 2);
    assert.equal(searches.length, 1);
  }
  for (const replies of [[blank], [batch, blank, blank], [batch, blank, batch], [batch, blank, { ...answer, stop_reason: 'max_tokens' }]]) {
    const { options, posts, searches } = await host([...replies]);
    const result = await answerWithSearch({ ...options, authorizeContinuation: () => true });
    assert.equal(result.status, 'undelivered');
    assert.equal(posts.length, replies.length);
    assert.equal(searches.length, replies.length === 1 ? 0 : 1);
    assert.ok(!('messages' in result));
  }
});

test('native text survives ordinary stops and conversion loss cannot authorize a new answer', async () => {
  for (const replies of [[answer], [batch, answer], [batch, { ...answer, stop_reason: 'stop_sequence' }]]) {
    for (const loss of [false, true]) {
      const { options, posts } = await host([...replies]);
      const result = await answerWithSearch({ ...options, readText: loss ? () => '' : undefined,
        authorizeContinuation: () => assert.fail('unexpected grant') });
      assert.equal(posts.length, replies.length);
      if (loss) {
        assert.equal(result.status, 'undelivered');
        assert.equal(result.reason, 'conversion_loss');
      } else {
        assert.equal(result.status, 'delivered');
        assert.equal(result.text, 'Seafoam');
      }
    }
  }
});

test('the complete read-only batch is checked before any execution and all results stay paired', async () => {
  const second = { ...call, id: 's2', input: { query: 'shade' } };
  for (const bad of [call, { ...call, id: 's2' }, { ...second, caller: { type: 'code_execution' } }, { ...second, id: '' }, { ...second, name: 'send_mail' }, { ...second, input: { query: ' ' } },
    { ...second, input: { query: 'x', extra: true } }, { type: 'server_tool_use' }]) {
    const { options, posts, searches } = await host([{ ...batch, content: [call, bad] }, answer]);
    const result = await answerWithSearch(options);
    assert.equal(result.status, 'undelivered');
    assert.equal(posts.length, 1);
    assert.equal(searches.length, 0);
  }
  const { options, posts, searches } = await host([{ ...batch, content: [call, second] }, blank, answer]);
  const result = await answerWithSearch({ ...options, authorizeContinuation: () => true });
  assert.equal(result.status, 'delivered');
  assert.deepEqual(searches, ['work order', 'shade']);
  assert.deepEqual(posts[2].messages.at(-2).content.map((/** @type {any} */ r) => r.tool_use_id), ['s1', 's2']);
  assert.deepEqual(result.messages.map(m => m.role), ['assistant', 'tool', 'assistant']);
});

test('the exact continuation needs fresh context, authority and a new ledger reservation', async () => {
  for (const denial of ['grant', 'expired', 'ledger', 'aborted', 'overflow', 'retry', 'transport', 'none']) {
    const { options, posts, events } = await host([batch, blank, answer]);
    const controller = new AbortController();
    const checks = /** @type {string[]} */ ([]);
    const sent = /** @type {string[]} */ ([]);
    let current = true;
    const result = await answerWithSearch({
      ...options, signal: controller.signal,
      policy: { ...options.policy, maxInputTokens: 5000 },
      verify(wire) {
        const quote = options.verify(wire);
        if (!quote || posts.length !== 2) return quote;
        return { ...quote, singleAttempt: denial !== 'retry', maxUnits: 15,
          count: { ...quote.count, uncachedTokens: denial === 'overflow' ? 5001 : 5000 } };
      },
      authorizeContinuation(wire, quote) {
        checks.push(wire.init.body);
        return current && denial !== 'grant' && quote.maxUnits === 15;
      },
      spend: { ...options.spend, ledger: { apply(attempt, event) {
        if (posts.length === 2 && event.type === 'reserve') {
          if (denial === 'ledger') return 'limit_exceeded';
          if (denial === 'aborted') controller.abort();
          if (denial === 'expired') current = false;
        }
        return options.spend.ledger.apply(attempt, event);
      } } },
      async sendOnce(url, init) {
        sent.push(init.body);
        if (posts.length === 2 && denial === 'transport') throw new Error('lost');
        return options.sendOnce(url, init);
      },
    });
    assert.equal(result.status, denial === 'none' ? 'delivered' : 'undelivered', denial);
    assert.equal(sent.length, ['none', 'transport'].includes(denial) ? 3 : 2, denial);
    assert.equal(result.attempts.length, sent.length);
    assert.equal(result.attempts[1].outcome, 'empty');
    if (sent.length === 3) {
      assert.deepEqual(checks, [sent[2], sent[2]]);
      assert.equal(new Set(result.attempts.map(a => a.attempt.requestId)).size, 3);
      assert.equal(new Set(result.attempts.map(a => a.attempt.attemptId)).size, 3);
      assert.equal(result.attempts[2].attempt.maxUnits, 15);
      assert.equal(result.attempts[2].usage.status, denial === 'transport' ? 'missing' : 'measured');
      assert.equal(events.filter(e => e.endsWith('/dispatch')).length, 3);
    }
  }
});

test('unverified or mismatched receipts never fund recovery or make an answer deliverable', async () => {
  for (const invalid of [{ usage: null }, { usage: { input_tokens: -1, output_tokens: 5 } },
    { usage: { input_tokens: 1, output_tokens: 257 } }, { usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 5000 } },
    { usage: { input_tokens: 1, output_tokens: 1, cache_creation: { ephemeral_5m_input_tokens: 6000 } } },
    { model: 'wrong' }, { id: 'msg-1' }, { type: 'error' }, { role: 'user' }]) {
    const { options, posts } = await host([batch, { ...blank, ...invalid }, answer]);
    const result = await answerWithSearch({ ...options, authorizeContinuation: () => true });
    assert.equal(result.status, 'undelivered', JSON.stringify(invalid));
    assert.equal(posts.length, 2);
    assert.equal(result.attempts[1].usage.status, 'missing');
  }
  for (const usage of /** @type {const} */ ([{ status: 'missing' }, { status: 'estimated', units: 1 },
    { status: 'measured', units: 21 }])) {
    for (const at of [2, 3]) {
      const { options, posts } = await host([batch, blank, answer]);
      const result = await answerWithSearch({ ...options, authorizeContinuation: () => true,
        readUsage: (data, attempt) => posts.length === at ? usage : options.readUsage(data, attempt) });
      assert.equal(result.status, 'undelivered');
      assert.equal(result.reason, 'usage_unverified');
      assert.equal(posts.length, at);
      assert.deepEqual(result.attempts.at(-1)?.usage, usage);
    }
  }
});

test('no match can yield a visible abstention, but a failed index cannot trigger a continuation', async () => {
  for (const failure of [false, true]) {
    const reply = { ...answer, content: [text('I could not verify the shade.')] };
    const { options, posts } = await host([batch, blank, reply], failure ? 'failed' : 'unavailable');
    const result = await answerWithSearch({ ...options, authorizeContinuation: () => true });
    assert.equal(result.status, failure ? 'undelivered' : 'delivered');
    assert.equal(posts.length, failure ? 2 : 3);
    if (result.status === 'delivered') assert.equal(result.text, reply.content[0].text);
  }
});

test('redelivering one turn cannot repeat even the initial search or release uncertain usage', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'delivery-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const ledger = openLedger(dir, () => route);
  const { options, posts, searches } = await host([batch, blank, answer]);
  const run = () => answerWithSearch({ ...options, spend: { ...options.spend, ledger },
    authorizeContinuation: () => true, readUsage: () => posts.length === 3 ? { status: 'missing' } : { status: 'measured', units: 0 } });
  const first = await run();
  assert.equal(first.status, 'undelivered');
  assert.equal(first.reason, 'usage_unverified');
  const duplicate = await run();
  assert.equal(duplicate.status, 'undelivered');
  assert.equal(duplicate.reason, 'duplicate');
  assert.equal(posts.length, 3);
  assert.equal(searches.length, 1);
  assert.deepEqual(await ledger.balance(), { settled: 0, outstanding: 20, available: 80 });
});

test('a cancellation at the provider edge still accounts for the response and exposes no partial save', async () => {
  for (const at of [1, 2, 3]) {
    const controller = new AbortController();
    const { options, posts, searches } = await host([batch, blank, answer]);
    const result = await answerWithSearch({ ...options, signal: controller.signal, authorizeContinuation: () => true,
      async sendOnce(url, init) {
        const response = await options.sendOnce(url, init);
        if (posts.length === at) controller.abort();
        return response;
      } });
    assert.equal(result.status, 'undelivered');
    assert.equal(result.reason, 'cancelled');
    assert.equal(posts.length, at);
    assert.equal(searches.length, at === 1 ? 0 : 1);
    assert.equal(result.attempts.at(-1)?.settlement.status, 'settled');
    assert.ok(!('messages' in result));
  }
});

test('a partial HTTP response never qualifies as an answer or a trigger, even with a parseable body', async () => {
  for (const reply of [blank, answer]) {
    const { options, posts } = await host([batch, reply, answer]);
    const result = await answerWithSearch({ ...options, authorizeContinuation: () => true,
      async sendOnce(url, init) {
        const response = await options.sendOnce(url, init);
        return posts.length === 2 ? new Response(response.body, { status: 206 }) : response;
      } });
    assert.equal(result.status, 'undelivered');
    assert.equal(result.attempts[1].settlement.status, 'held');
    assert.equal(posts.length, 2);
  }
});

test('a prepared record, automatic lookup and SDK tool parts survive delivery and the next prepared turn', async () => {
  const conversationId = 'sale';
  const source = { conversationId, messageId: '1', sequence: 1, revision: 'v1',
    speaker: /** @type {const} */ ('visitor'), text: 'Work order shade Seafoam', startByte: 0, endByte: 24 };
  const records = new Map();
  const memory = createChatMemory({ model, models: createModelFacts({ refreshMs: false }), maxMessages: 4,
    store: { get: async id => records.get(id) ?? null, save: async record => { records.set(conversationId, record); return true; } },
    generate: async () => ({ finishReason: 'stop', text: '{"schemaVersion":"continuity-record-v1","entries":[]}' }),
    searchIndex: { searchCandidates: async () => [source], readSource: async () => source },
  });
  /** @type {import('@alysium/rosemary').MemoryMessage[]} */
  const history = [
    { role: 'user', content: source.text }, { role: 'assistant', content: 'Recorded.' },
    { role: 'user', content: [{ type: 'text', text: 'Check stock.' }] },
    { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'stock', toolName: 'inventory', input: {} }] },
    { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'stock', toolName: 'inventory', output: { type: 'json', value: { count: 2 } } }] },
    { role: 'assistant', content: 'Two left.' },
  ];
  assert.equal((await memory.compact({ conversationId, history })).status, 'saved');
  const turn = await memory.prepareTurn({ conversationId, history, message });
  assert.equal(turn.status, 'ready');
  assert.match(String(turn.messages[0].content), /continuity-record-v1/);
  assert.match(String(turn.messages.at(-2)?.content), /Work order shade Seafoam/);
  const { options, posts } = await host([batch, blank, { ...answer, content: [...batch.content.slice(0, 1), ...answer.content] }, answer]);
  const policy = { route: { ...route, modelId: model } };
  /** @type {typeof options} */
  const settings = { ...options, policy, verify(wire) {
    const proof = options.verify(wire);
    return proof && JSON.parse(wire.init.body).model === route.modelId ? { ...proof, route: policy.route } : null;
  } };
  const reply = await answerWithSearch({ ...settings, turn, authorizeContinuation: () => true });
  assert.equal(reply.status, 'delivered');
  assert.equal(posts[0].model, 'claude-haiku-5-5');
  assert.deepEqual(posts[0].messages[2], { role: 'assistant', content: [{ type: 'tool_use', name: 'inventory', id: 'stock', input: {} }] });
  assert.deepEqual(posts[0].messages[3], { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'stock', content: '{"count":2}' }] });
  assert.deepEqual(posts[2].messages.at(-3).content, batch.content);
  const saved = [...history, message, ...reply.messages];
  assert.doesNotMatch(JSON.stringify(saved), /thinking|signed|original question now|continuity-record-v1/);
  const next = await memory.prepareTurn({ conversationId, history: saved, message: { role: 'user', content: 'Repeat.' } });
  assert.equal(next.status, 'ready');
  const again = await answerWithSearch({ ...settings, turn: next, spend: { ...settings.spend, deliveryId: 'two' } });
  assert.equal(again.status, 'delivered');
  assert.deepEqual(posts[3].messages.find((/** @type {any} */ m) => m.content[0]?.type === 'tool_use').content, [call]);
  assert.doesNotMatch(JSON.stringify(posts[3]), /signed|original question now/);
});

test('unsupported message parts and unmatched results stop before any POST', async () => {
  for (const old of /** @type {const} */ ([
    { role: 'user', content: [{ type: 'image', image: 'file' }] },
    { role: 'assistant', content: [{ type: 'reasoning', text: 'private' }] },
    { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'missing', toolName: 't', output: { type: 'text', value: 'oops' } }] },
  ])) {
    const { options, posts } = await host([answer]);
    const result = await answerWithSearch({ ...options, turn: { ...options.turn, messages: [old, message] } });
    assert.equal(result.status, 'undelivered');
    assert.equal(posts.length, 0);
  }
});
