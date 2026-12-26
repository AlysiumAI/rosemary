// Copied into the temporary app by scripts/check-ai-sdk.mjs. Rosemary resolves from the installed tarball.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { createChatMemory, createModelFacts } from '@alysium/rosemary';
import { searchExample } from './search-example.mjs';

globalThis.fetch = async () => { throw new Error('Network disabled'); };
const fromApp = createRequire(join(process.argv[2], 'package.json'));
const ai = fromApp('ai');
const { MockLanguageModelV3 } = fromApp('ai/test');
const version = fromApp('ai/package.json').version;
const major = Number(version.split('.')[0]);
assert.ok(major === 6 || major === 7, `Unsupported ai ${version}`);
const docs = readFileSync('node_modules/@alysium/rosemary/docs/ai-sdk.md', 'utf8');
const example = searchExample(docs, major);
const model = 'anthropic/claude-haiku-5.5';
const instructions = 'Do not invent details.';
const conversationId = 'demo';
const message = { role: /** @type {const} */ ('user'), content: 'Do we have a reservation?' };
const models = createModelFacts({ refreshMs: false });
const usage = { inputTokens: {}, outputTokens: {} };
const text = 'Your reservation is R-17.';
const source = { conversationId, messageId: 'booking', sequence: 1, speaker: /** @type {const} */ ('agent'),
  revision: 'v1', startByte: 0, endByte: Buffer.byteLength(text), text };

/** @param {string} path */
function setup(path) {
  return createChatMemory({ model, models, compaction: false,
    search: { resultBytes: path === 'room' ? 144 : 8192 },
    searchIndex: {
      searchCandidates: async ({ query }) => {
        if (path === 'failure') throw new Error('Index offline');
        return query === 'booking' ? [source] : [];
      },
      readSource: async () => source,
    } });
}

/** A script at the provider interface. Both modes get exactly the same steps.
 * @param {string[]} queries
 * @param {string} answer
 */
function script(queries, answer) {
  /** @type {any[][]} */
  const prompts = [];
  /** @param {{ prompt: any[] }} request */
  function next({ prompt }) {
    const index = prompts.push(prompt) - 1;
    assert.ok(index < 3, 'unbounded continuation');
    const query = queries[index];
    const part = query
      ? { type: 'tool-call', toolName: 'search_conversation', toolCallId: `call${index}`, input: JSON.stringify({ query }) }
      : { type: 'text', text: answer };
    return { part, finishReason: { unified: query ? 'tool-calls' : 'stop', raw: 'mock' } };
  }
  const mock = new MockLanguageModelV3({
    modelId: model,
    doGenerate: async (/** @type {any} */ request) => {
      const { part, finishReason } = next(request);
      return { content: [part], finishReason, usage, warnings: [] };
    },
    doStream: async (/** @type {any} */ request) => {
      const { part, finishReason } = next(request);
      const chunks = part.type === 'text'
        ? [{ type: 'text-start', id: 'a' }, { type: 'text-delta', id: 'a', delta: answer }, { type: 'text-end', id: 'a' }]
        : [part];
      return { stream: new ReadableStream({ start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.enqueue({ type: 'finish', finishReason, usage });
        controller.close();
      } }) };
    },
  });
  Object.assign(globalThis, { AI_SDK_DEFAULT_PROVIDER: { languageModel: (/** @type {string} */ id) => {
    assert.equal(id, model);
    return mock;
  } } });
  return prompts;
}

const input = { conversationId, instructions, history: [], message };
for (const generate of [ai.generateText, ai.streamText]) {
  const original = await setup('miss').prepareTurn(input);
  assert.equal(original.status, 'ready');
  script(['reservation'], 'No matches.');
  /** @type {any} */
  const baseline = await generate({ model, ...(major === 6 ? { system: instructions } : { instructions }),
    messages: original.messages, tools: original.tools });
  const steps = await baseline.steps;
  assert.equal(steps.length, 1);
  assert.equal(steps[0].toolResults.length, 1);
  assert.equal(await baseline.text, '');
  assert.equal(await baseline.finishReason, 'tool-calls');
}
console.log(`ai ${version} one step, both modes: 1 tool result, text=""`);

const cases = [
  { path: 'found', queries: ['booking'], results: ['verified'], answer: text },
  { path: 'miss', queries: ['reservation'], results: ['unavailable'], answer: 'No matches.' },
  { path: 'failure', queries: ['booking'], results: ['failed'], answer: 'I could not check earlier messages.' },
  { path: 'repeat', queries: ['reservation', 'booking'], results: ['unavailable', 'verified'], answer: text },
  { path: 'room', queries: ['reservation', 'booking'], results: ['unavailable', 'room_used'], answer: 'No search room left.' },
  { path: 'limit', queries: ['reservation', 'reservation', 'reservation'], results: ['unavailable', 'unavailable', 'unavailable'],
    answer: '', error: 'Search step limit reached before an answer.' },
  { path: 'blank', queries: ['booking'], results: ['verified'], answer: '  ', error: 'The model returned no answer.' },
];
for (const mode of ['generateText', 'streamText']) {
  for (const { path, queries, results, answer, error } of cases) {
    const memory = setup(path);
    const prompts = script(queries, answer);
    /** @type {any[]} */
    let saved = [];
    if (mode === 'generateText') {
      const turn = await memory.prepareTurn(input);
      assert.equal(turn.status, 'ready');
      /** @type {string[]} */
      const output = [];
      saved = await example.generate({ ...input, model, turn, generateText: ai.generateText,
        console: { log: (/** @type {string} */ value) => output.push(value) } });
      assert.deepEqual(output, [error ?? answer], path);
    } else {
      const { POST } = await example.route({ ...ai, memory, instructions, loadChat: () => [],
        saveChat: (/** @type {string} */ id, /** @type {any[]} */ messages) => { saved = messages; }, waitUntil: assert.fail });
      const response = await POST({ json: () => ({ conversationId, message }) });
      const events = String(await response.text()).split('\n').filter((line) => line.startsWith('data: {'))
        .map((line) => JSON.parse(line.slice(6)));
      assert.deepEqual(events.filter((event) => event.type === 'error').map((event) => event.errorText), error ? [error] : [], path);
      assert.equal(events.filter((event) => event.type === 'finish').length, error ? 0 : 1, path);
      if (!error) assert.equal(events.filter((event) => event.type === 'text-delta').map((event) => event.delta).join(''), answer, path);
    }
    assert.equal(prompts.length, Math.min(3, queries.length + 1), path);
    for (const prompt of prompts) {
      assert.equal(prompt[0].role, 'system');
      assert.equal(prompt[0].content, instructions);
    }
    if (error) {
      assert.deepEqual(saved, [], path);
      continue;
    }
    const history = JSON.parse(JSON.stringify(saved));
    assert.deepEqual(history.map((/** @type {any} */ item) => item.role),
      ['user', ...queries.flatMap(() => ['assistant', 'tool']), 'assistant'], path);
    for (const [index, query] of queries.entries()) {
      const call = history[1 + index * 2].content[0];
      const result = history[2 + index * 2].content[0];
      assert.equal(call.toolName, 'search_conversation');
      assert.equal(call.toolCallId, `call${index}`);
      assert.deepEqual(call.input, { query });
      assert.equal(result.toolCallId, call.toolCallId);
      assert.equal(result.output.value.status, results[index]);
      assert.deepEqual(prompts[index + 1].at(-1).content[0].output, result.output);
      if (results[index] === 'verified') assert.equal(result.output.value.passages[0].text, text);
    }
    assert.equal(history.at(-1).content[0].text, answer);
    const followUp = { ...input, history, message: { role: /** @type {const} */ ('user'), content: 'Continue.' } };
    const following = await memory.prepareTurn(followUp);
    assert.equal(following.status, 'ready');
    assert.deepEqual(following.messages.slice(0, -1), history);
    const replay = script([], 'OK');
    await example.generate({ ...followUp, model, turn: following, generateText: ai.generateText, console: { log() {} } });
    // The provider adds optional fields with value undefined. Compare what survives on the wire.
    assert.deepEqual(JSON.parse(JSON.stringify(replay[0].slice(2, -1))), history.slice(1));
  }
  console.log(`ai ${version} ${mode}: ${cases.length}/${cases.length} paths passed`);
}

// Run the complete example for the installed AI SDK version.
/** @type {import('@alysium/rosemary').MemoryGenerateRequest[]} */
const requests = [];
const chatPrompts = script([], 'OK');
const chat = await example.quickstart((/** @type {import('@alysium/rosemary').MemoryOptions} */ options) => {
  assert.ok(options.searchIndex);
  assert.equal(options.search, undefined, 'the first example uses the default automatic lookup and tool');
  assert.equal(options.compaction, undefined, 'the first example keeps compaction enabled by default');
  const generate = options.generate;
  assert.ok(generate);
  return createChatMemory({ ...options, models, maxMessages: 2, generate(request) {
    requests.push(request);
    return generate(request);
  } });
}, ai.generateText, { log() {} });
assert.deepEqual(chatPrompts.map((prompt) => prompt[0].content), ['You plan trips.', 'You plan trips.']);
const summary = script([], '{"schemaVersion":"continuity-record-v1","entries":[]}');
const compact = await chat.memory.compact({ conversationId: chat.conversationId, history: chat.history });
assert.equal(compact.status, 'saved');
assert.equal(summary.length, 1);
assert.match(requests[0].instructions, /continuity-record-v1/);
assert.equal(summary[0][0].role, 'system');
assert.equal(summary[0][0].content, requests[0].instructions);
assert.equal(summary[0][1].content[0].text, requests[0].prompt);
// The first user turn is now outside the verbatim tail. Neither a setting nor a tool call requests automatic recall.
const remembered = await chat.memory.prepareTurn({ conversationId: chat.conversationId, history: chat.history,
  message: { role: 'user', content: 'Repeat my Lisbon plan.' }, instructions: 'You plan trips.' });
assert.equal(remembered.status, 'ready');
assert.ok(String(remembered.messages[0].content).includes('continuity-record-v1'));
assert.ok(remembered.messages.slice(1, -1).some((/** @type {import('@alysium/rosemary').MemoryMessage} */ m) => String(m.content).includes('Plan two days in Lisbon.')));
const lookup = remembered.tools.search_conversation;
assert.ok(lookup);
const found = await lookup.execute({ query: 'Lisbon' });
assert.ok(found.status === 'verified');
assert.equal(found.passages[0].text, 'Plan two days in Lisbon.');
const foreign = await chat.memory.prepareTurn({ conversationId: 'different-chat', history: [], message });
assert.equal(foreign.status, 'ready');
assert.equal((await foreign.tools.search_conversation?.execute({ query: 'Lisbon' }))?.status, 'unavailable');
const follow = script(['', 'Lisbon'], 'Your Lisbon plan.');
/** @type {string[]} */
const output = [];
await example.quickstart((/** @type {import('@alysium/rosemary').MemoryOptions} */ options) => createChatMemory({ ...options, models }), ai.generateText,
  { log: (/** @type {string} */ line) => output.push(line) });
assert.equal(follow.length, 3);
assert.equal(follow[2].at(-1).content[0].output.value.passages[0].text, 'Plan two days in Lisbon.');
assert.deepEqual(output, ['Your Lisbon plan.', 'Your Lisbon plan.']);
console.log('ai ' + version + ' quickstart: instructions, record, automatic recall, scoped tool and final answer passed');
