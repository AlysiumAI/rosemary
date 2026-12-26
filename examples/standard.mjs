import { readFileSync } from 'node:fs';
import { createChatMemory, createModelFacts } from '@alysium/rosemary';

// One fictional, append-only chat. No model or network calls.
const { conversation: conversationId, messages: history } = JSON.parse(
  readFileSync(new URL('./moonwalk.json', import.meta.url), 'utf8')
);
const records = new Map();
/** @type {import('@alysium/rosemary').ConversationSearchSource[]} */
const sources = Object.values(history).map(({ role, content: text }, i) => ({
  conversationId, messageId: String(i + 1), sequence: i + 1, revision: 'v1',
  speaker: role === 'user' ? 'visitor' : 'agent', text, startByte: 0, endByte: Buffer.byteLength(text),
}));
const words = (/** @type {string} */ text) => text.toLowerCase().match(/[a-z]+/g) ?? [];

const memory = createChatMemory({
  model: 'anthropic/claude-haiku-5.5',
  models: createModelFacts({ refreshMs: false }),
  maxMessages: 2, // Keep the last exchange in full. Compaction and search stay on.
  store: {
    get: async id => records.get(id) ?? null,
    save: async ({ conversationId: id, expectedCoveredThrough, ...record }) => {
      if ((records.get(id)?.coveredThrough ?? 0) !== expectedCoveredThrough) return false;
      records.set(id, record);
      return true;
    },
  },
  // Scripted writer. Quote each user message and cite its original bytes.
  generate: async ({ prompt }) => {
    const entries = [];
    for (const { source } of JSON.parse(prompt).units) {
      const { id: sourceId, speaker, text: quote } = source;
      if (speaker !== 'visitor') continue;
      const citation = { sourceId, speaker, quote, startByte: 0, endByte: Buffer.byteLength(quote) };
      entries.push({ category: 'goal', claim: { text: quote, citations: [citation] } });
    }
    return { finishReason: 'stop', text: JSON.stringify({ schemaVersion: 'continuity-record-v1', entries }) };
  },
  searchIndex: {
    async searchCandidates({ conversationId: id, query, limit }) {
      if (id !== conversationId) return [];
      const asked = new Set(words(query));
      return sources.map(row => ({ row, hits: words(row.text).filter(word => asked.has(word)).length }))
        .filter(item => item.hits > 0).sort((a, b) => b.hits - a.hits)
        .slice(0, limit).map(item => item.row);
    },
    async readSource({ conversationId: id, messageId }) {
      return sources.find(row => row.conversationId === id && row.messageId === messageId) ?? null;
    },
  },
});

// Force a save for this short demo. In an app, compact after a reply when turn.recordDue is true.
const saved = await memory.compact({ conversationId, history });
if (saved.status !== 'saved' || saved.coveredThrough !== 4) throw new Error('Expected a saved record');
const turn = await memory.prepareTurn({
  conversationId, history,
  message: { role: 'user', content: 'What flyer headline did you suggest for the moonlit walk?' },
});
if (turn.status !== 'ready') throw new Error(turn.reason);
if (turn.messages.length !== 5) throw new Error('Expected a record, last exchange, automatic lookup and new question');
const [notes, question, reply, lookup] = turn.messages;
if (question !== history[4] || reply !== history[5]) throw new Error('Expected the last exchange in full');

// Read the final JSON line, separate from any original user quotes above it.
const lastLine = (/** @type {string} */ text) => JSON.parse(text.slice(text.lastIndexOf('\n') + 1));
const record = lastLine(notes.content);
let meeting;
for (const { claim } of record.entries) {
  if (claim.citations[0].sourceId === '3') meeting = claim.text;
}
if (meeting !== "Let's meet at the north gate at 8 pm on Friday.") throw new Error('Expected the meeting in the reused record');

// Check the automatic lookup against a separate tool call, as a model might make.
function headline(/** @type {import('@alysium/rosemary').MemorySearchResult | undefined} */ result) {
  if (result?.status !== 'verified') return;
  const passage = result.passages.find(p => p.citation.messageId === '2' && p.citation.speaker === 'agent');
  return passage?.text.match(/“[^”]+”/)?.[0];
}
const search = await turn.tools.search_conversation?.execute({ query: 'flyer headline' });
const title = headline(search);
if (title !== '“Follow the Moon Through Otter Park”') throw new Error('Expected the exact flyer headline');
if (headline(lastLine(lookup.content)) !== title) throw new Error('Expected automatic lookup');

const output = [
  `Saved a record covering messages 1-${saved.coveredThrough} of ${history.length}. Kept messages 5-6 in full.`,
  `Reused from the record: ${meeting}`,
  `Found automatically and verified by search (message 2): ${title}`,
].join('\n');
console.log(output);
