import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createChatMemory, createModelFacts } from '@alysium/rosemary';
import { boundRecord } from './fixtures/bound-record.mjs';

const conversationId = 'packing';
const user = /** @param {string} content */ (content) => ({ role: /** @type {const} */ ('user'), content });
const message = user('Which map version?');
const history = [
  user('Pack the map dated Tuesday.'),
  { role: /** @type {const} */ ('assistant'), content: 'I suggested a compass.' },
  user('Correction, use the Friday edition.'),
  user('Keep the bags light.'),
];
const request = { conversationId, history, message };

// A record in the previous format, with a citation but without the deciding detail.
const record = {
  schemaVersion: 'continuity-record-v1', frame: 'user_data', tainted: false,
  entries: [{ category: 'goal', claim: { text: 'Pack the map', tainted: false, citations: [
    { sourceId: '1', speaker: 'visitor', sequence: 1, startByte: 0, endByte: 12, quote: 'Pack the map', tainted: false },
  ] } }],
};
/** @param {readonly import('@alysium/rosemary').MemoryMessage[]} source */
function storeFor(source, coveredThrough = 3) {
  const saved = boundRecord({ conversationId, history: source }, { coveredThrough, record: JSON.stringify({
    record, model: 'fixture/writer', estimatorVersion: 'utf8-bytes-div2-v1',
    writerPromptSha256: 'e7764d2b320982c314bd9df7091d0b12fb4ce6f32a7694e22222b503d7907c2f',
  }) });
  return { get: async () => saved, save: async () => assert.fail('prepareTurn must not write') };
}

const options = {
  model: 'fixture/chat',
  models: createModelFacts({ gateway: false, models: { 'fixture/chat': { contextWindowTokens: 128_000 } } }),
  search: /** @type {const} */ (false),
  store: storeFor(history),
  generate: async () => assert.fail('prepareTurn must not generate'),
};

test('compaction.verbatimUserTokens accepts only nonnegative safe integers', () => {
  for (const verbatimUserTokens of [0, 1, 16_000, Number.MAX_SAFE_INTEGER]) {
    assert.doesNotThrow(() => createChatMemory({ ...options, compaction: { verbatimUserTokens } }));
  }
  for (const value of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, null, '0', false]) {
    const verbatimUserTokens = /** @type {number} */ (value);
    assert.throws(() => createChatMemory({ ...options, compaction: { verbatimUserTokens } }),
      { name: 'TypeError', message: /compaction\.verbatimUserTokens/ });
  }
});

test('the same saved record supports original context at zero and quotes before the unchanged JSON by default', async () => {
  const original = await createChatMemory({ ...options, compaction: { verbatimUserTokens: 0 } }).prepareTurn(request);
  const quoted = await createChatMemory(options).prepareTurn(request);
  assert.ok(original.status === 'ready' && quoted.status === 'ready');
  const [note, json] = String(original.messages[0].content).split('\n\n');
  assert.ok(note.startsWith('These are partial notes on the first 3 messages') && !note.includes('Friday'));
  assert.equal(json, JSON.stringify(record));
  const content = String(quoted.messages[0].content);
  assert.ok(content.startsWith(note + '\n') && content.endsWith('\n\n' + json));
  assert.match(content, /map dated Tuesday.*Correction, use the Friday edition/);
  assert.doesNotMatch(content, /compass|bags light|Which map version/);
  assert.deepEqual(quoted.messages.slice(1), [history[3], message]);
  assert.deepEqual(quoted.compactionWindow, original.compactionWindow);
  assert.equal(quoted.recordDue, original.recordDue);
  assert.ok(quoted.estimatedInputTokens > original.estimatedInputTokens);
  assert.equal((await options.store.get()).record.includes('Friday'), false);
});

test('the cap counts the complete escaped record and retains a fitting recent quote at the exact boundary', async () => {
  const correction = user('Friday 🌙 ' + '"\\\n'.repeat(140));
  const recent = [history[0], correction];
  const both = [history[0], user('Earlier draft'), correction];
  /** @param {typeof history} source @param {number} verbatimUserTokens */
  async function prepare(source, verbatimUserTokens) {
    const memory = createChatMemory({ ...options, store: storeFor(source, source.length), compaction: { verbatimUserTokens } });
    const turn = await memory.prepareTurn({ ...request, history: source });
    assert.ok(turn.status === 'ready');
    const tokens = /** @param {unknown} value */ (value) => Math.ceil(Buffer.byteLength(JSON.stringify(value)) / 2) + 4;
    assert.equal(turn.estimatedInputTokens, tokens(turn.messages[0]) + tokens([message]));
    return turn;
  }
  const full = await prepare(both, 16_000);
  const plain = await prepare(both, 0);
  const cost = full.estimatedInputTokens - plain.estimatedInputTokens;
  assert.ok(cost > 0);
  assert.deepEqual(await prepare(both, cost), full);
  const smaller = await prepare(both, cost - 1);
  assert.ok(smaller.estimatedInputTokens < full.estimatedInputTokens);
  assert.match(String(smaller.messages[0].content), /Friday 🌙/);
  assert.doesNotMatch(String(smaller.messages[0].content), /map dated Tuesday/);
  assert.deepEqual(await prepare(recent, 1), await prepare(recent, 0));
});

test('automatic search and tool room survive at the model, host and price limits', async () => {
  const text = history[1].content;
  const source = { conversationId, messageId: '2', sequence: 2, speaker: /** @type {const} */ ('agent'),
    revision: 'v1', text, startByte: 0, endByte: Buffer.byteLength(text) };
  const searchIndex = { matches: /** @type {const} */ ('meaning'), searchCandidates: async () => [source], readSource: async () => source };
  /** @param {Partial<import('@alysium/rosemary').MemorySettings> & { compaction?: import('@alysium/rosemary').CompactionOptions }} settings */
  async function prepare(settings) {
    const turn = await createChatMemory({ ...options, search: undefined, searchIndex, ...settings }).prepareTurn(request);
    assert.ok(turn.status === 'ready' && turn.compactionWindow && turn.tools.search_conversation);
    assert.match(String(turn.messages.at(-2)?.content), /suggested a compass/);
    assert.equal(turn.messages.at(-1), message);
    assert.ok(turn.tools.search_conversation.usage.resultBytes > 0);
    return { ...turn, usage: turn.tools.search_conversation.usage, reserve: turn.maxInputTokens - turn.compactionWindow.hardLimitTokens };
  }
  const original = await prepare({ compaction: { verbatimUserTokens: 0 } });
  const full = await prepare({});
  assert.match(String(full.messages[0].content), /Friday edition/);
  const limit = original.estimatedInputTokens + original.reserve;
  const models = createModelFacts({ gateway: false, models: { [options.model]: {
    contextWindowTokens: 128_000, priceStep: { state: 'threshold', threshold: limit + 1 },
  } } });
  for (const settings of [{ maxInputTokens: limit }, { maxOutputTokens: 128_000 - limit }, { models }]) {
    const tight = await prepare(settings);
    assert.deepEqual(tight.messages, original.messages);
    assert.equal(tight.estimatedInputTokens, original.estimatedInputTokens);
    assert.deepEqual(tight.usage, original.usage);
  }
});

test('a once-only count measures the original plan and cannot cause an unmeasured quote to be added', async () => {
  const source = [...history, user('Long recent message. '.repeat(100))];
  const input = { ...request, history: source };
  const settings = { ...options, compaction: { atTokens: 900 } };
  const original = await createChatMemory({ ...options, compaction: { atTokens: 900, verbatimUserTokens: 0 } }).prepareTurn(input);
  assert.ok(original.status === 'ready' && original.recordDue);
  for (const count of [700, 0]) {
    /** @type {string[]} */
    const seen = [];
    const turn = await createChatMemory({ ...settings, countTokens: ({ text }) => { seen.push(text); return count; } }).prepareTurn(input);
    assert.ok(turn.status === 'ready');
    assert.deepEqual(seen, [JSON.stringify(original.messages)]);
    assert.deepEqual(turn.messages, original.messages);
    assert.equal(turn.estimatedInputTokens, count || original.estimatedInputTokens);
    assert.equal(turn.recordDue, count === 0);
    assert.equal(turn.tokenCount.status, count ? 'counted' : 'failed');
  }
});

test('a revoked, cross-chat or edited prefix supplies neither a record nor quotes', async () => {
  const settings = { ...options, maxMessages: 1 };
  const memory = createChatMemory(settings);
  const edited = [...history];
  edited[2] = user('Correction, use the Sunday edition.');
  for (const result of [
    await memory.prepareTurn({ ...request, history: edited }),
    await memory.prepareTurn({ ...request, conversationId: 'other' }),
    await createChatMemory({ ...settings, store: { ...options.store, get: async () => null } }).prepareTurn(request),
  ]) {
    assert.ok(result.status === 'ready');
    assert.deepEqual(result.messages, [history[3], message]);
  }
  const changing = [...history];
  const searchIndex = { searchCandidates: async () => { changing[2] = edited[2]; return []; }, readSource: async () => null };
  const result = await createChatMemory({ ...settings, search: true, searchIndex }).prepareTurn({ ...request, history: changing });
  assert.deepEqual(result, { status: 'refused', reason: 'invalid_turn' });
});

test('a tool continuation keeps its entire required exchange without quoting its user twice', async () => {
  /** @type {import('@alysium/rosemary').MemoryMessage[]} */
  const source = [...history, { role: /** @type {const} */ ('assistant'), content: 'Checking luggage.' }];
  const tool = { role: /** @type {const} */ ('tool'), content: 'Two bags.' };
  const memory = createChatMemory({ ...options, store: storeFor(source, source.length), maxMessages: 0 });
  const turn = await memory.prepareTurn({ conversationId, history: source, message: tool });
  assert.ok(turn.status === 'ready');
  assert.deepEqual(turn.messages.slice(1), [...source.slice(3), tool]);
  assert.match(String(turn.messages[0].content), /Friday edition/);
  assert.doesNotMatch(String(turn.messages[0].content), /bags light/);
});

test('custom serialization cannot expose unchecked text or break a ready turn', async () => {
  const source = [history[0], { ...user('Hidden withdrawal'), toJSON: () => null }];
  const settings = { ...options, store: storeFor(source, source.length) };
  const input = { ...request, history: source };
  const plain = await createChatMemory({ ...settings, compaction: { verbatimUserTokens: 0 } }).prepareTurn(input);
  assert.equal(plain.status, 'ready');
  assert.deepEqual(await createChatMemory(settings).prepareTurn(input), plain);
});

test('the 12,000 default can be raised without making a record due or invoking a counter', async () => {
  const source = [history[0], user('Friday edition. ' + 'map '.repeat(8_000))];
  const settings = { ...options, store: storeFor(source, source.length), countTokens: () => assert.fail('no count due') };
  const input = { ...request, history: source };
  const plain = await createChatMemory(settings).prepareTurn(input);
  const intermediate = [history[0], user('Issue. ' + 'map '.repeat(6_400))];
  const limited = await createChatMemory({ ...settings, store: storeFor(intermediate, 2) }).prepareTurn({ ...input, history: intermediate });
  assert.ok(limited.status === 'ready');
  assert.doesNotMatch(String(limited.messages[0].content), /Issue\. map/);
  assert.ok(plain.status === 'ready' && !plain.recordDue);
  assert.doesNotMatch(String(plain.messages[0].content), /Friday edition|map dated Tuesday/);
  const raised = await createChatMemory({ ...settings, compaction: { verbatimUserTokens: 20_000, atTokens: 1_000 } }).prepareTurn(input);
  assert.ok(raised.status === 'ready' && !raised.recordDue);
  assert.match(String(raised.messages[0].content), /Friday edition/);
  assert.ok(raised.estimatedInputTokens > plain.estimatedInputTokens + 16_000);
  assert.equal(raised.tokenCount.status, 'estimated');
});
