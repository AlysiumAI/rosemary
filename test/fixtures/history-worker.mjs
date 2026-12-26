import { once } from 'node:events';
import { createChatMemory, createModelFacts } from '@alysium/rosemary';

// Another Node process starts on the empty chat, then waits for the parent store to decide its conditional save.
const [job] = await once(process, 'message');
const memory = createChatMemory({
  model: 'anthropic/claude-haiku-5.5', models: createModelFacts({ refreshMs: false }), search: false, maxMessages: 1,
  store: {
    getHistoryRevision: async () => job.historyRevision,
    get: async () => null,
    async save(request) {
      process.send?.(request);
      const [saved] = await once(process, 'message');
      return saved;
    },
  },
  generate: async () => ({ finishReason: 'stop', text: '{"schemaVersion":"continuity-record-v1","entries":[]}' }),
});
process.send?.(await memory.compact(job));
process.disconnect?.();
