import assert from 'node:assert/strict';

/** Run the AI SDK guide's snippets with the app's own imports and storage.
 * @param {string} guide
 * @param {number} major
 */
export function searchExample(guide, major) {
  const blocks = [...guide.matchAll(/```js\r?\n([\s\S]*?)```/g)].map((match) => match[1]);
  const helpers = blocks.find((code) => code.includes('function chatOptions('));
  const generate = blocks.find((code) => code.includes('await generateText(chatOptions('));
  const route = blocks.find((code) => code.includes('export async function POST('));
  assert.ok(helpers && generate && route, 'search examples for generateText and streamText');
  const options = major === 6 ? helpers.replace('model, instructions, messages:', 'model, system: instructions, messages:') : helpers;
  const start = blocks.find(code => code.includes("const conversationId = 'lisbon-trip'") &&
    code.includes(major === 6 ? '...result.response.messages' : '...result.responseMessages'));
  assert.ok(start, `AI SDK ${major} quickstart`);
  const quickstart = start.replace(/^import .*$/gm, '');
  const AsyncFunction = /** @type {FunctionConstructor} */ (Object.getPrototypeOf(async () => {}).constructor);
  return {
    quickstart: new AsyncFunction('createChatMemory', 'generateText', 'console',
      `${quickstart}\nreturn { memory, history, conversationId };`),
    generate: new AsyncFunction('{ generateText, model, instructions, turn, history, message, console, memory, conversationId }',
      `${options}\n${generate}\nreturn history;`),
    route: new AsyncFunction('{ memory, instructions, loadChat, saveChat, streamText, createUIMessageStream, createUIMessageStreamResponse, waitUntil }',
      `${options}\n${route.replace(/^import .*$/gm, '').replace(/^export /gm, '')}\nreturn { maxDuration, POST };`),
  };
}
