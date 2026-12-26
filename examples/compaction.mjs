import { readFileSync } from 'node:fs';
import { createChatMemory, createModelFacts } from '@alysium/rosemary';
// A fictional, append-only chat in chronological order.
const { conversation: conversationId, messages: history } = JSON.parse(readFileSync(new URL('./moonwalk.json', import.meta.url), 'utf8'));
const records = new Map(); // The app's record store: one row per chat.
const memory = createChatMemory({ model: 'anthropic/claude-haiku-5.5', models: createModelFacts({ refreshMs: false }),
  search: false, maxMessages: 2, // the newest 2 messages stay beside the record
  store: {
    get: async (id) => records.get(id) ?? null,
    // A conditional write: it saves only while the chat's count is still the one the job started from.
    save: async ({ conversationId: id, expectedCoveredThrough, ...saved }) => { if ((records.get(id)?.coveredThrough ?? 0) !== expectedCoveredThrough) return false; records.set(id, saved); return true; },
  },
  // In an app: (request) => generateText(request), for the SDK's own summary model. This stand-in quotes each user message.
  generate: async ({ prompt }) => ({ finishReason: 'stop', text: JSON.stringify({ schemaVersion: 'continuity-record-v1',
    entries: JSON.parse(prompt).units.flatMap((/** @type {any} */ { source: { id: sourceId, speaker, text: quote } }) => (speaker !== 'visitor' ? []
      : [{ category: 'goal', claim: { text: quote, citations: [{ sourceId, speaker, quote, startByte: 0, endByte: Buffer.byteLength(quote) }] } }])) }) }),
});
// After the reply, in waitUntil or a WDK step; the next turn never waits for it.
console.log(await memory.compact({ conversationId, history }));
const turn = await memory.prepareTurn({ conversationId, history, message: { role: 'user', content: 'When and where are we meeting for the walk?' } });
console.dir(turn.status === 'ready' && turn.messages, { depth: 2 }); // The record includes the north gate meeting at 8 pm on Friday.
