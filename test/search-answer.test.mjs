import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { searchExample } from './fixtures/search-example.mjs';

const docs = () => readFileSync(new URL('../docs/ai-sdk.md', import.meta.url), 'utf8');

test('the AI SDK example stops explicitly after three tool steps, even with text before the last call', async () => {
  const { generate } = searchExample(docs(), 7);
  /** @type {string[]} */
  const printed = [];
  const history = await generate({
    turn: { messages: [], tools: {} }, history: [], console: { log: (/** @type {string} */ text) => printed.push(text) },
    generateText: (/** @type {any} */ options) => {
      for (const length of [1, 2, 3]) assert.equal(options.stopWhen({ steps: Array(length) }), length === 3);
      return { steps: [{ text: 'Looking that up…', finishReason: 'tool-calls', toolCalls: [] }] };
    },
  });
  assert.deepEqual(printed, ['Search step limit reached before an answer.']);
  assert.deepEqual(history, []);
});

test('a streamed preamble followed by a blank final step sends a UI error and saves nothing', async () => {
  const { route } = searchExample(docs(), 7);
  /** @type {any[]} */
  const parts = [];
  const { POST } = await route({
    memory: { prepareTurn: () => ({ status: 'ready', recordDue: true, messages: [], tools: {} }) },
    loadChat: () => [], saveChat: assert.fail, waitUntil: assert.fail,
    streamText: () => ({
      steps: [{ text: '  ', finishReason: 'stop', toolCalls: [] }],
      toUIMessageStream: () => [{ type: 'text-delta', delta: 'Checking…' }],
    }),
    createUIMessageStream: (/** @type {any} */ { execute }) => execute({ writer: { write: parts.push.bind(parts) } }),
    createUIMessageStreamResponse: (/** @type {any} */ { stream }) => stream,
  });
  await POST({ json: () => ({ conversationId: 'trip', message: { role: 'user', content: 'Where?' } }) });
  assert.deepEqual(parts, [
    { type: 'text-delta', delta: 'Checking…' },
    { type: 'error', errorText: 'The model returned no answer.' },
  ]);
});

test('a tool call on the final step takes precedence over a normal stop with a preamble', async () => {
  const { generate } = searchExample(docs(), 6);
  const last = { finishReason: 'stop', text: 'Checking…', toolCalls: [{ toolName: 'search_conversation' }] };
  /** @type {string[]} */
  const printed = [];
  const history = await generate({
    turn: { messages: [], tools: {} }, history: [], console: { log: (/** @type {string} */ value) => printed.push(value) },
    generateText: () => ({ ...last, steps: [last, last, last], response: { messages: [] } }),
  });
  assert.deepEqual(printed, ['Search step limit reached before an answer.']);
  assert.deepEqual(history, []);
});
