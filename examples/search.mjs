import { readFileSync } from 'node:fs';
import { createChatMemory, createModelFacts } from '@alysium/rosemary';
// A fictional, append-only chat in chronological order.
const { conversation: conversationId, messages: history } = JSON.parse(readFileSync(new URL('./moonwalk.json', import.meta.url), 'utf8'));
/** @type {import('@alysium/rosemary').ConversationSearchSource[]} */
const matches = Object.values(history).map(({ role, content: text }, i) => ({ conversationId, messageId: String(i + 1), sequence: i + 1,
  speaker: role === 'user' ? 'visitor' : 'agent', startByte: 0, endByte: Buffer.byteLength(text), revision: 'v1', text }));
const words = (/** @type {string} */ text) => text.toLowerCase().match(/[a-z]+/g) ?? [];
const memory = createChatMemory({ model: 'anthropic/claude-haiku-5.5', models: createModelFacts({ refreshMs: false }), compaction: false, searchIndex: {
  searchCandidates: async ({ query, limit }) => { const asked = new Set(words(query)); // ranked by the words each shares with the query
    return matches.map((match) => ({ match, shared: words(match.text).filter((word) => asked.has(word)).length }))
      .filter(({ shared }) => shared > 0).sort((a, b) => b.shared - a.shared).slice(0, limit).map(({ match }) => match); },
  readSource: async (request) => (request.conversationId === conversationId && matches.find(({ messageId }) => messageId === request.messageId)) || null,
} });
const turn = await memory.prepareTurn({ conversationId, history, message: { role: 'user', content: 'What flyer headline did you suggest for the moonlit walk?' } });
if (turn.status !== 'ready') throw new Error(turn.reason);
// Stand in for two model steps offline. See "Answering after search" in docs/ai-sdk.md for the bounded AI SDK loop.
const search = await turn.tools.search_conversation?.execute({ query: 'flyer headline' });
const answer = search?.status === 'verified' ? search.passages.find(p => p.citation.speaker === 'agent')?.text.match(/“[^”]+”/)?.[0] : search?.status;
console.dir({ search, answer: answer ?? 'No verified quote.' }, { depth: 5 });
