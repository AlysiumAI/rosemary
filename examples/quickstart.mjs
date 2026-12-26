import assert from 'node:assert/strict';
import { createChatMemory, createModelFacts } from '@alysium/rosemary';

const conversationId = 'lisbon';
/** @type {{role: 'user' | 'assistant', content: string}[]} */
const history = [
  {
    role: 'user',
    content: 'I need a hotel near the station. My train arrives late on Friday, so please find one with a 24-hour front desk and a short walk from the platform.',
  },
  { role: 'assistant', content: 'Your booking code is R-17.' },
  { role: 'user', content: 'Meet me at the station at noon.' },
  { role: 'assistant', content: 'See you there.' },
];

// Search only the messages saved so far in this append-only chat.
/** @returns {import('@alysium/rosemary').ConversationSearchSource[]} */
function passages() {
  return history.map(({ role, content: text }, i) => ({
    conversationId, messageId: String(i + 1), sequence: i + 1, revision: 'v1',
    speaker: role === 'user' ? 'visitor' : 'agent', text,
    startByte: 0, endByte: Buffer.byteLength(text),
  }));
}

/** @type {import('@alysium/rosemary').MemorySavedRecord | null} */
let saved = null;
const memory = createChatMemory({
  model: 'anthropic/claude-haiku-5.5',
  models: createModelFacts({ refreshMs: false }),
  compaction: { atTokens: 200 }, // Lower the threshold for this short demo.
  store: {
    async get(id) {
      return id === conversationId ? saved : null;
    },
    async save({ conversationId: id, expectedCoveredThrough, ...next }) {
      if (id !== conversationId || (saved?.coveredThrough ?? 0) !== expectedCoveredThrough) return false;
      saved = next;
      return true;
    },
  },
  // Stand in for a summary model by quoting the user's meeting request.
  async generate({ prompt }) {
    const { id: sourceId, speaker, text: quote } = JSON.parse(prompt).units[2].source;
    const citation = { sourceId, speaker, quote, startByte: 0, endByte: Buffer.byteLength(quote) };
    const claim = { text: quote, citations: [citation] };
    return {
      finishReason: 'stop',
      text: JSON.stringify({ schemaVersion: 'continuity-record-v1', entries: [{ category: 'goal', claim }] }),
    };
  },
  searchIndex: {
    async searchCandidates({ conversationId: id, query, limit }) {
      if (id !== conversationId) return [];
      return passages().filter(p => p.text.toLowerCase().includes(query.toLowerCase())).slice(0, limit);
    },
    async readSource({ conversationId: id, messageId }) {
      return passages().find(p => p.conversationId === id && p.messageId === messageId) ?? null;
    },
  },
});

// Prepare the packing question before adding it to the chat.
const message = /** @type {const} */ ({ role: 'user', content: 'What should I pack?' });
const packing = await memory.prepareTurn({ conversationId, history, message });
assert.equal(packing.status, 'ready');

// Save the exchange, then wait for the record so the next turn can use it.
history.push(message, { role: 'assistant', content: 'Bring a raincoat.' });
if (packing.recordDue) {
  const job = await memory.compact({ conversationId, history });
  assert.equal(job.status, 'saved');
}

const turn = await memory.prepareTurn({
  conversationId, history,
  message: { role: 'user', content: 'What was my booking code?' },
});
assert.equal(turn.status, 'ready');
assert.equal(turn.record?.coveredThrough, 4);
const [notes, question, reply, lookup] = turn.messages;
assert.equal(question, history[4]);
assert.equal(reply, history[5]);

// Inspect the saved claim separately from any original text in the model input.
const record = JSON.parse(String(notes.content).split('\n').at(-1) ?? '');
const meeting = record.entries[0].claim.text;
assert.equal(meeting, history[2].content);

// Check that automatic lookup and the callable tool both found the earlier reply.
const result = await turn.tools.search_conversation?.execute({ query: 'booking code' });
assert.equal(result?.status, 'verified');
const [match] = result.passages;
assert.equal(match.text, history[1].content);
assert.ok(String(lookup.content).includes(match.text));

console.log(`Record (messages 1-${turn.record.coveredThrough}): ${meeting}`);
console.log(`Recent exchange: ${question.content} ${reply.content}`);
console.log(`Search (message ${match.citation.sequence}): ${match.text}`);
