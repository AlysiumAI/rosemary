import { boundRecord } from './fixtures/bound-record.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createChatMemory, createModelFacts } from '@alysium/rosemary';

/** @typedef {import('@alysium/rosemary').ConversationSearchPorts} Ports */
/** @typedef {import('@alysium/rosemary').MemoryMessage} Message */
const models = createModelFacts({ refreshMs: false });
const setup = { model: 'anthropic/claude-haiku-5.5', models };
const conversationId = 'stay';
/** @param {string} content @returns {Message} */
const user = content => ({ role: 'user', content });
/** @param {string} content @returns {Message} */
const assistant = content => ({ role: 'assistant', content });
const message = user('What is my Lisbon lodging address?');
const history = [
  user('Lisbon lodging address is 45 Sunset Avenue.'), assistant('Noted.'),
  user('Lisbon lodging address still needed?'), assistant('Lisbon lodging address, yes.'),
  user('Lisbon lodging address please.'), assistant('Looking now.'),
];

/** @param {Message[]} chat @param {number[]} order */
function ranked(chat, order) {
  const rows = order.map(sequence => {
    const entry = chat[sequence - 1];
    const text = String(entry.content);
    const speaker = entry.role === 'user' ? /** @type {const} */ ('visitor') : /** @type {const} */ ('agent');
    return { conversationId, messageId: `m${sequence}`, speaker, sequence, startByte: 0, endByte: Buffer.byteLength(text), revision: 'a', text };
  });
  const counts = { requests: 0, reads: 0 };
  /** @type {Ports} */
  const index = {
    async searchCandidates({ limit }) {
      counts.requests++;
      return rows.slice(0, limit).map(({ text, ...ref }) => ref);
    },
    async readSource({ messageId }) {
      counts.reads++;
      return rows.find(row => row.messageId === messageId) ?? null;
    },
  };
  return { index, counts };
}

test('backfill cannot cross scope, use a changed revision, or expose revoked or failed reads', async () => {
  const chat = [
    user('Lisbon lodging address first.'), assistant('Lisbon lodging address second.'),
    user('Lisbon lodging address third.'), assistant('Lisbon lodging address fourth.'),
    ...history.slice(2),
  ];
  const { index, counts } = ranked(chat, [7, 6, 4, 1, 2, 3, 5]);
  /** @type {unknown[]} */
  const events = [];
  const memory = createChatMemory({ ...setup, compaction: false, maxMessages: 4, onEvent: event => events.push(event),
    searchIndex: {
      async searchCandidates(request) {
        const refs = await index.searchCandidates({ ...request, limit: 7 });
        return refs.map(ref => ref.sequence === 4 ? { ...ref, conversationId: 'elsewhere' } : ref);
      },
      async readSource(request) {
        const row = await index.readSource(request);
        assert.ok(row);
        if (row.sequence === 1) return null;
        if (row.sequence === 2) return { ...row, revision: 'b' };
        if (row.sequence === 3) throw new Error('no longer authorized');
        return row;
      },
    } });
  const turn = await memory.prepareTurn({ conversationId, history: chat, message });
  assert.equal(turn.status, 'ready');
  assert.deepEqual(turn.messages, [...chat.slice(4), message]);
  // The third reference is out of scope. The seventh is beyond the requested prefix.
  assert.deepEqual(counts, { requests: 1, reads: 5 });
  assert.deepEqual(events, [{ type: 'search_failed', reason: 'read_failed', conversationId }]);
});

test('three visible matches leave room for a hidden address on the same automatic lookup', async () => {
  const { index, counts } = ranked(history, [5, 4, 3, 1]);
  const turn = await createChatMemory({ ...setup, compaction: false, maxMessages: 4, searchIndex: index })
    .prepareTurn({ conversationId, history, message });
  assert.equal(turn.status, 'ready');
  assert.equal(turn.messages.length, 6);
  const content = String(turn.messages.at(-2)?.content);
  assert.deepEqual(JSON.parse(content.split('\n\n').at(-1) ?? '').passages.map(
    (/** @type {{text: string}} */ passage) => passage.text), [history[0].content]);
  assert.ok(Buffer.byteLength(content) <= 4096);
  assert.equal(counts.requests, 1);
  assert.equal(counts.reads, 4);
  assert.ok(turn.tools.search_conversation);
  const followup = await turn.tools.search_conversation.execute({ query: 'Sunset' });
  assert.equal(followup.status, 'verified');
  assert.deepEqual(followup.passages.map(p => p.citation.sequence), [1, 3, 4, 5]);
});

test('a longer fresh passage still supplies the uncited correction in the same message', async () => {
  const quote = 'Lisbon lodging address pending.';
  const chat = [user(quote + ' Update, Lisbon lodging address is 7 Orchard Row.'), ...history.slice(1)];
  const citation = { sourceId: '1', sequence: 1, speaker: 'visitor', startByte: 0, endByte: Buffer.byteLength(quote), quote, tainted: false };
  const entries = [{ category: 'open_item', claim: { text: quote, citations: [citation], tainted: false } }];
  const saved = { coveredThrough: 2, record: JSON.stringify({ record: { schemaVersion: 'continuity-record-v1', frame: 'user_data', tainted: false, entries } }) };
  const { index } = ranked(chat, [1]);
  const memory = createChatMemory({ ...setup, store: { get: async () => boundRecord({ conversationId, history: chat }, saved), save: async () => false },
    generate: async () => assert.fail('no writer'), searchIndex: index });
  const turn = await memory.prepareTurn({ conversationId, history: chat, message });
  assert.equal(turn.status, 'ready');
  assert.match(String(turn.messages[0].content), /partial notes/);
  assert.match(String(turn.messages.at(-2)?.content), /7 Orchard Row/);
});

test('a record already quotes the prior and latest rates, but a later return to the first rate is new evidence', async () => {
  const first = 'The "studio tariff" is €400.';
  const chat = [
    user(first), assistant('OK.'),
    user('The "studio tariff" is now €500.'), assistant('OK.'),
    user(first), assistant('OK.'),
    user('Next item.'), assistant('Ready.'),
  ];
  /** @param {number} sequence */
  function claim(sequence) {
    const text = String(chat[sequence - 1].content);
    const citation = { sourceId: String(sequence), sequence, speaker: 'visitor', startByte: 0, endByte: Buffer.byteLength(text),
      quote: text, tainted: false };
    return { text, citations: [citation], tainted: false };
  }
  const entries = [{ category: 'correction', prior: claim(1), latest: claim(3) }];
  const saved = { coveredThrough: 6, record: JSON.stringify({ record: { schemaVersion: 'continuity-record-v1', frame: 'user_data', tainted: false, entries } }) };
  for (const matches of /** @type {const} */ (['words', 'meaning'])) {
    const { index, counts } = ranked(chat, [3, 1, 5]);
    const memory = createChatMemory({ ...setup, store: { get: async () => boundRecord({ conversationId, history: chat }, saved), save: async () => false },
      generate: async () => assert.fail('no writer'), searchIndex: { ...index, matches } });
    const turn = await memory.prepareTurn({ conversationId, history: chat, message: user('Current studio tariff?') });
    assert.equal(turn.status, 'ready');
    assert.match(String(turn.messages[0].content), /partial notes/);
    const result = JSON.parse(String(turn.messages.at(-2)?.content).split('\n\n').at(-1) ?? '');
    assert.deepEqual(result.passages.map((/** @type {{citation: {sequence: number}}} */ p) => p.citation.sequence), [5]);
    assert.equal(counts.requests, 1);
  }
});
