import { MockLanguageModelV3 } from 'ai/test';

// The README uses a string model ID. Route it through the real AI SDK to a local provider.
globalThis.AI_SDK_DEFAULT_PROVIDER = {
  languageModel: (modelId) => new MockLanguageModelV3({
    modelId,
    doGenerate: async ({ prompt }) => ({
      content: [{ type: 'text', text: `Reply to ${prompt.filter(message => message.role !== 'system').length} message(s)` }],
      finishReason: { unified: 'stop', raw: 'stop' },
      usage: { inputTokens: {}, outputTokens: {} },
      warnings: [],
    }),
  }),
};
