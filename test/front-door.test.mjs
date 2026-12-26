import { modelList } from './fixtures/model-list.mjs';
import assert from 'node:assert/strict';
import { boundRecord } from './fixtures/bound-record.mjs';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createChatMemory, createModelFacts } from '@alysium/rosemary';
import { createCountedTokenEstimator, defaultTokenEstimator, planMemoryTurn } from '@alysium/rosemary/core';
import { createHost, data } from './fixtures/recall-host.mjs';

/** @typedef {import('@alysium/rosemary').MemoryMessage} MemoryMessage */

const model = 'anthropic/claude-haiku-5.5';
/** The Gateway list shipped in the package, never refreshed: these tests make no network calls. */
const models = createModelFacts({ refreshMs: false });
/** Recent mode: compaction and search off. */
const setup = { model, compaction: /** @type {const} */ (false), search: /** @type {const} */ (false), models };
/**
 * What compaction needs: a store, here with nothing saved or the given record, and a model call no turn makes.
 * @param {import('@alysium/rosemary').MemorySavedRecord | null} [saved]
 */
const recordParts = (saved = null) => ({
  /** @type {import('@alysium/rosemary').MemoryRecordStore} */
  store: { get: async () => saved, save: async () => false },
  /** @type {import('@alysium/rosemary').MemoryGenerate} */
  generate: async () => assert.fail('a turn never writes a record'),
});

/** @type {MemoryMessage[]} */
const history = [
  { role: 'user', content: 'Plan two days in Lisbon.' },
  { role: 'assistant', content: 'Day one: Alfama and the castle. Day two: Belém and the river.' },
  { role: 'user', content: 'Swap the days.' },
  { role: 'assistant', content: 'Done: Belém first, then Alfama.' },
];
/** @type {MemoryMessage} */
const message = { role: 'user', content: 'What is on day two now?' };
const turn = { conversationId: 'lisbon-trip', instructions: 'You plan trips.', history, message };
/** About 210,000 tokens in the estimate: past Haiku 5.5's price step at 100,001, within its window. */
/** @type {MemoryMessage[]} */
const longChat = Array.from({ length: 20 }, (_, index) => ({ role: index % 2 ? 'assistant' : 'user', content: 'Notes. '.repeat(3_000) }));

test('setup names searchIndex or search: false while search is on without an index, as it is by default', () => {
  for (const settings of [{ model, ...recordParts() }, { model, compaction: false }, { model, compaction: { atPercent: 80 }, ...recordParts() },
    { model, compaction: false, search: true }]) {
    // @ts-expect-error Deliberately leaves search on without an index; the declarations already require one.
    assert.throws(() => createChatMemory(settings), (error) => {
      assert.ok(error instanceof Error && error.message.includes('searchIndex') && error.message.includes('search: false'), `${error} names both`);
      assert.ok(!error.message.includes('compaction'), `${error.message} leaves out compaction`);
      return true;
    });
  }
});

test('compaction is on by default, in any of its forms, once it has a store and generate', () => {
  for (const compaction of [undefined, true, {}, { atPercent: 80 }]) {
    assert.equal(typeof createChatMemory({ model, compaction, search: false, ...recordParts() }).compact, 'function');
  }
});

test('setup is synchronous and returns the turn call', () => {
  const memory = createChatMemory({ model, compaction: false, search: false });
  assert.equal(typeof memory.prepareTurn, 'function');
  assert.ok(!(memory instanceof Promise));
});

test("a ready turn sends the history that fits, then the message, as the app's own objects", async () => {
  const prepared = await createChatMemory(setup).prepareTurn(turn);
  assert.ok(prepared.status === 'ready');
  assert.equal(prepared.messages.length, 5);
  [...history, message].forEach((sent, index) => assert.equal(prepared.messages[index], sent));
  // The instructions count toward the estimate, but the app passes them to the model call itself: AI SDK 7 refuses a
  // system message among the messages.
  const withoutInstructions = await createChatMemory(setup).prepareTurn({ ...turn, instructions: undefined });
  assert.ok(withoutInstructions.status === 'ready');
  assert.deepEqual(withoutInstructions.messages, prepared.messages);
  assert.ok(prepared.estimatedInputTokens > withoutInstructions.estimatedInputTokens);
});

test("the whole window is available unless the app reserves reply space or caps input", async () => {
  for (const [settings, limit] of /** @type {const} */ ([
    [{}, 1_000_000],
    [{ maxInputTokens: 100_000 }, 100_000],
    [{ maxOutputTokens: 4_096 }, 995_904],
    [{ maxOutputTokens: 8_192 }, 991_808],
    [{ maxInputTokens: 999_000 }, 999_000],
    [{ maxInputTokens: 999_000, maxOutputTokens: 8_192 }, 991_808],
  ])) {
    const prepared = await createChatMemory({ ...setup, ...settings }).prepareTurn(turn);
    assert.ok(prepared.status === 'ready');
    assert.equal(prepared.maxInputTokens, limit);
    assert.deepEqual(prepared.priceStep, { state: 'threshold', threshold: 100_001 });
  }
});

test('a maxOutputTokens that leaves the hard limit at 0 refuses every turn as required_input_overflow, and a larger one as budget_unavailable', async () => {
  // Haiku 5.5's window is 1,000,000 tokens. With search on, the messages leave the search room, 4,845 tokens, under the
  // hard limit, so a hard limit smaller than that room refuses the same way.
  const searchIndex = { searchCandidates: async () => [], readSource: async () => null };
  for (const [settings, maxOutputTokens, reason] of /** @type {const} */ ([
    [{ search: false }, 1_000_000, 'required_input_overflow'],
    [{ search: false }, 1_000_001, 'budget_unavailable'],
    [{ search: true, searchIndex }, 1_000_000 - 4_845, 'required_input_overflow'],
    [{ search: true, searchIndex }, 1_000_000 - 4_844, 'budget_unavailable'],
    [{ search: true, searchIndex }, 1_000_000, 'budget_unavailable'],
  ])) {
    for (const memory of [createChatMemory({ ...setup, ...settings, maxOutputTokens }), createChatMemory({ ...setup, ...settings, ...recordParts(), compaction: {}, maxOutputTokens })]) {
      assert.deepEqual(await memory.prepareTurn(turn), { status: 'refused', reason }, `${maxOutputTokens}, search ${settings.search}`);
    }
  }
});

test('the price step is reported, never applied', async () => {
  const prepared = await createChatMemory(setup).prepareTurn({ ...turn, history: longChat });
  assert.ok(prepared.status === 'ready');
  assert.equal(prepared.messages.length, 21);
  assert.ok(prepared.estimatedInputTokens > 100_001, `${prepared.estimatedInputTokens} crosses the step`);
});

/** A chat with tool calls, in AI SDK `ModelMessage` shapes. Groups: [0], [1–4], [5–8], [9–10]. */
/** @type {MemoryMessage[]} */
const toolChat = [
  { role: 'assistant', content: 'Hi! Where are you headed?' },
  { role: 'user', content: 'What is the weather in Lisbon?' },
  { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'call-1', toolName: 'weather', input: { city: 'Lisbon' } }] },
  { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'call-1', toolName: 'weather', output: { type: 'json', value: { celsius: 21 } } }] },
  { role: 'assistant', content: 'It is 21 °C in Lisbon.' },
  { role: 'user', content: 'And in Porto?' },
  { role: 'assistant', content: [{ type: 'text', text: 'Checking.' }, { type: 'tool-call', toolCallId: 'call-2', toolName: 'weather', input: { city: 'Porto' } }] },
  { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'call-2', toolName: 'weather', output: { type: 'json', value: { celsius: 18 } } }] },
  { role: 'assistant', content: 'Porto is 18 °C.' },
  { role: 'user', content: 'Thanks. What should I pack?' },
  { role: 'assistant', content: 'A light jacket and sunscreen.' },
];
/** The tool result for the call just made, sent as the turn's message: it continues the exchange in progress. */
const toolContinuation = { ...turn, history: toolChat.slice(0, 7), message: toolChat[7] };

const AsyncFunction = /** @type {FunctionConstructor} */ (Object.getPrototypeOf(async () => {}).constructor);
/** The direct `/core` call in docs/low-level-apis.md, run as written there, with its inputs passed by name. */
const readmeRecipe = (() => {
  const page = readFileSync(new URL('../docs/low-level-apis.md', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  const code = page.match(/```js\nimport \{ createCountedTokenEstimator, defaultTokenEstimator, planMemoryTurn \} from '@alysium\/rosemary\/core';\n([\s\S]*?)```/)?.[1];
  assert.ok(code, 'docs/low-level-apis.md shows the direct /core call');
  const inputs = 'conversationId, instructions, history, message, model, contextWindowTokens, maxOutputTokens, compaction, maxInputTokens, maxMessages, count, searchRoom, saved';
  return new AsyncFunction(`{ ${inputs}, createCountedTokenEstimator, defaultTokenEstimator, planMemoryTurn }`, `${code}
return { plan, messages, conversation };`);
})();

/**
 * @param {import('@alysium/rosemary').PrepareTurnRequest} request
 * @param {Pick<import('@alysium/rosemary').MemoryOptions, 'compaction' | 'maxInputTokens' | 'maxMessages'> & { contextWindowTokens: number, count?: number, searchRoom?: number,
 *   saved?: import('@alysium/rosemary').MemorySavedRecord | null }} settings
 * @returns {Promise<{ plan: import('@alysium/rosemary/core').MemoryTurnPlan<import('@alysium/rosemary/core').SourceHistoryGroup>, messages: MemoryMessage[] | null,
 *   conversation: import('@alysium/rosemary/core').EstimatedRequest<import('@alysium/rosemary/core').SourceHistoryGroup> }>}
 */
const planDirectly = (request, settings) => readmeRecipe({
  searchRoom: 0, saved: null, ...request, ...settings, model: 'fixture/answer', maxOutputTokens: 1_000, createCountedTokenEstimator, defaultTokenEstimator,
  planMemoryTurn,
});

/**
 * A record as compact() saves it, covering the first coveredThrough messages: one entry quoting message 2.
 * @param {number} coveredThrough
 * @returns {import('@alysium/rosemary').MemorySavedRecord}
 */
const savedThrough = (coveredThrough) => ({ coveredThrough, record: JSON.stringify({
  record: { schemaVersion: 'continuity-record-v1', frame: 'user_data', tainted: false, entries: [{ category: 'goal', claim: {
    text: 'Two days', tainted: false, citations: [{ sourceId: '2', speaker: 'visitor', sequence: 2, startByte: 5, endByte: 13, quote: 'two days', tainted: false }],
  } }] },
  model: 'fixture/served-writer', writerPromptSha256: 'e7764d2b320982c314bd9df7091d0b12fb4ce6f32a7694e22222b503d7907c2f', estimatorVersion: 'utf8-bytes-div2-v1',
}) });

/**
 * No record, then records saved inside a group, at a group's end, through the whole history and past it.
 * @param {readonly MemoryMessage[]} history
 */
function recordPoints(history) {
  const inside = history.findIndex((entry, index) => index + 1 < history.length && history[index + 1].role !== 'user') + 1;
  const end = history.findIndex((entry, index) => history[index + 1]?.role === 'user') + 1;
  return [null, ...new Set([inside, end, history.length, history.length + 1].filter((point) => point > 0))];
}

/** @param {number} contextWindowTokens */
const modelWithWindow = (contextWindowTokens) =>
  createModelFacts({ gateway: false, models: { 'fixture/answer': { contextWindowTokens, priceStep: { state: 'none_published' } } } });

/** @param {readonly MemoryMessage[]} messages */
function toolCallIds(messages) {
  const ids = { calls: new Set(), results: new Set() };
  for (const { content } of messages) {
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (part.type === 'tool-call') ids.calls.add(part.toolCallId);
      if (part.type === 'tool-result') ids.results.add(part.toolCallId);
    }
  }
  return ids;
}

/**
 * A front-door turn's messages against the direct call's: a record message by its content, every other message as the
 * app's own object.
 * @param {readonly unknown[]} sent
 * @param {readonly unknown[]} expected
 * @param {boolean} recordFirst
 */
function assertSameMessages(sent, expected, recordFirst) {
  assert.equal(sent.length, expected.length);
  sent.forEach((entry, index) => (recordFirst && index === 0 ? assert.deepEqual(entry, expected[0]) : assert.equal(entry, expected[index])));
}

test("a turn equals the low-level guide's direct /core call: the same kept messages, estimate, refusal reason and window report", async () => {
  const turns = [turn, { ...turn, history: toolChat }, { ...turn, instructions: undefined, history: toolChat }, { ...turn, history: [] }, toolContinuation];
  let ready = 0, budgetLimited = 0, policyLimited = 0, refused = 0, due = 0, raised = 0, withRecord = 0, recordUnused = 0;
  // Compaction off, then on: by default, with a target and with a lower percentage. With appLimit, the app's
  // maxInputTokens sets the hard limit, 20 tokens under the model's own.
  for (const [compaction, appLimit] of /** @type {const} */ ([[false, false], [undefined, false], [{ atTokens: 300 }, false], [{ atPercent: 50, atTokens: 400 }, true]])) {
    for (const request of turns) {
      for (const point of compaction === false ? [null] : recordPoints(request.history)) {
        const saved = point === null ? null : boundRecord(request, savedThrough(point));
        for (const maxMessages of [undefined, 0, 1, 2, 5, 6, 10]) {
          // maxInputTokens must be positive.
          for (let limit = appLimit ? 7 : 0; limit <= 600; limit += 7) {
            const contextWindowTokens = limit + 1_000 + (appLimit ? 20 : 0);
            const maxInputTokens = appLimit ? limit : undefined;
            const prepared = await createChatMemory({
              ...setup, ...recordParts(saved), model: 'fixture/answer', compaction, maxMessages, maxInputTokens, maxOutputTokens: 1_000,
              models: modelWithWindow(contextWindowTokens), onEvent: () => { recordUnused++; },
            }).prepareTurn(request);
            const { plan, messages } = await planDirectly(request, { contextWindowTokens, compaction, maxInputTokens, maxMessages, saved });
            if (plan.status === 'refused') {
              refused++;
              assert.deepEqual(prepared, { status: 'refused', reason: plan.reason });
              continue;
            }
            assert.ok(prepared.status === 'ready' && messages);
            ready++;
            if (plan.selection.state === 'budget_limited') budgetLimited++;
            if (plan.selection.state === 'policy_limited') policyLimited++;
            if (plan.mode === 'compaction') withRecord++;
            assertSameMessages(prepared.messages, messages, plan.mode === 'compaction');
            assert.equal(prepared.estimatedInputTokens, plan.estimatedInputTokens);
            assert.equal(prepared.maxInputTokens, limit);
            assert.deepEqual(prepared.compactionWindow, plan.compactionWindow);
            assert.equal(prepared.recordDue, plan.compactionWindow?.due === true);
            assert.equal(prepared.compactionWindow === undefined, compaction === false);
            if (prepared.recordDue) due++;
            if (prepared.compactionWindow?.raisedFrom) raised++;
          }
        }
      }
    }
  }
  // The sweep reaches every outcome: refusals, history cut by the budget and by maxMessages, records due and raised
  // targets, records sent and records left out.
  assert.ok(ready > 0 && budgetLimited > 0 && policyLimited > 0 && refused > 0 && due > 0 && raised > 0 && withRecord > 0 && recordUnused > 0,
    `${ready} ready, ${budgetLimited} budget-limited, ${policyLimited} policy-limited, ${refused} refused, ${due} due, ${raised} raised, `
    + `${withRecord} with a record, ${recordUnused} left out`);
});

/** @type {import('@alysium/rosemary').ConversationSearchPorts} */
const emptyIndex = { searchCandidates: async () => [], readSource: async () => null };

test("with search on, a turn equals the low-level guide's direct /core call with both limits lowered by the search room", async () => {
  // The room, as the estimate measures text: 527 tokens for the tool's 1,046-byte definition (its name, description and
  // JSON Schema) and 4,318 for 8,192 bytes of results plus 436 bytes of controls.
  const searchRoom = 4_845;
  let ready = 0, refused = 0, due = 0, reported = 0, withRecord = 0;
  // Compaction off and on, as in the sweep above. With appLimit, the app's maxInputTokens sets the hard limit.
  for (const [compaction, appLimit] of /** @type {const} */ ([[false, false], [false, true], [undefined, false], [{ atTokens: 300 }, false], [{ atPercent: 50, atTokens: 400 }, true]])) {
    for (const request of [turn, { ...turn, history: toolChat }, toolContinuation]) {
      for (const point of compaction === false ? [null] : recordPoints(request.history)) {
        const saved = point === null ? null : boundRecord(request, savedThrough(point));
        for (const maxMessages of [undefined, 0, 2, 6]) {
          // Up to 700 tokens: below about 600, the turn has no room for a record and its note.
          for (let limit = appLimit ? 7 : 0; limit <= 700; limit += 11) {
            // The hard limit is limit plus the room, so the messages get limit.
            const contextWindowTokens = limit + searchRoom + 1_000 + (appLimit ? 20 : 0);
            const maxInputTokens = appLimit ? limit + searchRoom : undefined;
            /** @type {import('@alysium/rosemary').PreparedTurn} */
            const prepared = await createChatMemory(/** @type {import('@alysium/rosemary').MemoryOptions} */ ({ model: 'fixture/answer', compaction,
              ...recordParts(saved), searchIndex: emptyIndex, maxMessages, maxInputTokens, maxOutputTokens: 1_000, models: modelWithWindow(contextWindowTokens) }))
              .prepareTurn(request);
            const { plan, messages } = await planDirectly(request, { contextWindowTokens, compaction, maxInputTokens, maxMessages, searchRoom, saved });
            if (plan.status === 'refused') {
              refused++;
              assert.deepEqual(prepared, { status: 'refused', reason: plan.reason });
              continue;
            }
            assert.ok(prepared.status === 'ready' && messages);
            ready++;
            if (plan.mode === 'compaction') withRecord++;
            assertSameMessages(prepared.messages, messages, plan.mode === 'compaction');
            assert.equal(prepared.estimatedInputTokens, plan.estimatedInputTokens);
            assert.deepEqual(prepared.compactionWindow, plan.compactionWindow);
            assert.equal(prepared.recordDue, plan.compactionWindow?.due === true);
            // The turn reports the whole hard limit; the messages, and the window report, get what the room leaves.
            assert.equal(prepared.maxInputTokens, limit + searchRoom);
            if (prepared.compactionWindow) {
              reported++;
              assert.equal(prepared.compactionWindow.hardLimitTokens, limit);
              assert.equal(prepared.compactionWindow.hardLimitSetBy, appLimit ? 'host_budget' : 'model_limit');
            }
            if (prepared.recordDue) due++;
          }
        }
      }
    }
  }
  assert.ok(ready > 0 && refused > 0 && reported > 0 && due > 0 && withRecord > 0,
    `${ready} ready, ${refused} refused, ${reported} window reports, ${due} due, ${withRecord} with a record`);
});

test("with countTokens, a count that fits or exceeds the estimate gives the low-level guide's direct /core call with createCountedTokenEstimator, and any other turn the call without it", async () => {
  let estimated = 0, fits = 0, overflows = 0, keptMore = 0, scaledDown = 0, gaveWay = 0, refused = 0, due = 0, withRecord = 0, recordDropped = 0;
  // Counts of a quarter, a third and all of the conversation's UTF-8 bytes: under the estimate's bytes over 2, and over it.
  for (const bytesPerToken of [4, 3, 1]) {
    /** @param {string} text */
    const answer = (text) => Math.ceil(Buffer.byteLength(text) / bytesPerToken);
    for (const [compaction, search] of /** @type {const} */ ([[false, false], [false, true], [undefined, false], [{ atTokens: 300 }, true]])) {
      // A counted turn keeps 1 token per byte for search, 9,674 by default; an estimated one, 4,845 estimated tokens.
      const [estimateRoom, countedRoom] = search ? [4_845, 9_674] : [0, 0];
      for (const request of [turn, { ...turn, instructions: undefined, history: toolChat }, toolContinuation]) {
        const system = request.instructions ? [{ role: 'system', content: request.instructions }] : [];
        for (const point of compaction === false ? [null] : recordPoints(request.history)) {
          const saved = point === null ? null : boundRecord(request, savedThrough(point));
          for (const maxMessages of [undefined, 0, 2, 6]) {
            for (let limit = 0; limit <= 600; limit += 13) {
              // A counted turn leaves limit for messages.
              const contextWindowTokens = limit + countedRoom + 1_000;
              /** @type {string[]} */
              const texts = [];
              /** @type {unknown[]} */
              const events = [];
              const prepared = await createChatMemory({
                // The low-level planner does not add the optional quote block after selection.
                model: 'fixture/answer', compaction: compaction === false ? false : { ...compaction, verbatimUserTokens: 0 },
                search, searchIndex: emptyIndex, maxMessages, maxOutputTokens: 1_000, models: modelWithWindow(contextWindowTokens),
                ...recordParts(saved), countTokens: (request) => { texts.push(request.text); return answer(request.text); }, onEvent: (event) => { events.push(event); },
              }).prepareTurn(request);
              const alone = await planDirectly(request, { contextWindowTokens, compaction, maxMessages, searchRoom: estimateRoom, saved });
              // The count measures what the estimate's plan would send in full, with no maxMessages and no limit: the record
              // and every message it doesn't fully cover when that plan sends the record, otherwise all of the history.
              const counted = { saved: alone.plan.status === 'ready' && alone.plan.mode === 'compaction' ? saved : null };
              const inFull = await planDirectly(request, { contextWindowTokens: 1e9, compaction, ...counted });
              const text = JSON.stringify([...system, ...inFull.messages ?? []]);
              // At most one count, of that conversation.
              assert.ok(texts.every((each) => each === text) && texts.length <= 1);
              const count = texts.length === 1 ? answer(text) : undefined;
              // a turn counts only when the estimate says a record is due or messages would be dropped.
              if (alone.plan.status === 'ready' && !alone.plan.compactionWindow?.due && alone.plan.selection.state !== 'budget_limited') {
                assert.equal(count, undefined);
              }
              // a count that fits, or one above the estimate, plans on the count's scale; a count above the estimate that
              // doesn't fit gives way to the estimate's plan when its own would refuse. Any other count leaves the estimate's plan.
              const fit = count !== undefined && count <= limit;
              const above = count !== undefined && count > defaultTokenEstimator.estimateInputTokens(inFull.conversation);
              const scaled = fit || above ? await planDirectly(request, { contextWindowTokens, compaction, maxMessages, count, searchRoom: countedRoom, ...counted }) : alone;
              const direct = fit || scaled.plan.status === 'ready' ? scaled : alone;
              if (above && !fit && direct === alone) gaveWay++;
              if (direct.plan.status === 'refused') {
                refused++;
                assert.deepEqual(prepared, { status: 'refused', reason: direct.plan.reason });
                // A count never refuses a turn the estimate alone would send.
                assert.equal(alone.plan.status, 'refused');
                continue;
              }
              assert.ok(prepared.status === 'ready' && direct.messages);
              assert.deepEqual(prepared.tokenCount, count === undefined ? { status: 'estimated' } : { status: 'counted', tokens: count, fits: count <= limit });
              assertSameMessages(prepared.messages, direct.messages, direct.plan.mode === 'compaction');
              assert.equal(prepared.estimatedInputTokens, direct.plan.estimatedInputTokens);
              assert.deepEqual(prepared.compactionWindow, direct.plan.compactionWindow);
              assert.equal(prepared.recordDue, direct.plan.compactionWindow?.due === true);
              assert.equal(prepared.maxInputTokens, limit + countedRoom);
              // A saved record the turn leaves out is reported once.
              assert.equal(events.length, saved && direct.plan.mode !== 'compaction' ? 1 : 0);
              // Nor does it send fewer messages, unless the app's count puts the estimate's selection over the limit.
              const sent = alone.messages?.length ?? 0;
              assert.ok(prepared.messages.length >= sent || above && !fit);
              if (count === undefined) {
                estimated++;
                continue;
              }
              if (fit) fits++;
              else overflows++;
              if (prepared.messages.length > sent) keptMore++;
              if (prepared.messages.length < sent) scaledDown++;
              if (prepared.recordDue) due++;
              if (direct.plan.mode === 'compaction') withRecord++;
              if (counted.saved && direct.plan.mode !== 'compaction') recordDropped++;
            }
          }
        }
      }
    }
  }
  // The sweep reaches every outcome: turns the estimate decides; counts that fit, some keeping more messages than the
  // estimate would; counts that don't fit, some above the estimate keeping fewer, and some whose own plan would refuse
  // giving way to the estimate's; refusals; records due on counted turns; and counted turns that send a saved record, or
  // leave out one the count measured because it no longer fits on the count's scale.
  assert.ok(estimated > 0 && fits > 0 && keptMore > 0 && overflows > 0 && scaledDown > 0 && gaveWay > 0 && refused > 0 && due > 0 && withRecord > 0
    && recordDropped > 0,
    `${estimated} estimated, ${fits} fit, ${keptMore} kept more, ${overflows} didn't fit, ${scaledDown} kept fewer, ${gaveWay} gave way, ${refused} refused, `
    + `${due} due, ${withRecord} with a record, ${recordDropped} left a measured record out`);
});

test('a tool call is never sent without its result, however tight the limits', async () => {
  for (const request of [{ ...turn, history: toolChat }, toolContinuation]) {
    for (const maxMessages of [undefined, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]) {
      for (let limit = 0; limit <= 600; limit += 3) {
        const prepared = await createChatMemory({ ...setup, model: 'fixture/answer', maxMessages, maxOutputTokens: 1_000, models: modelWithWindow(limit + 1_000) })
          .prepareTurn(request);
        if (prepared.status !== 'ready') continue;
        const { calls, results } = toolCallIds(prepared.messages);
        assert.deepEqual([...calls].sort(), [...results].sort(), `limit ${limit}, maxMessages ${maxMessages}`);
      }
    }
  }
});

test('a message that answers the last assistant message keeps the exchange it continues', async () => {
  const answer = { ...turn, history: [toolChat[1], toolChat[2]], message: toolChat[3] };
  const prepared = await createChatMemory({ ...setup, maxMessages: 1 }).prepareTurn(answer);
  assert.ok(prepared.status === 'ready');
  assert.deepEqual(prepared.messages, toolChat.slice(1, 4));
  // When even that exchange doesn't fit, the turn is refused rather than sent without the call.
  const tight = createChatMemory({ ...setup, model: 'fixture/answer', maxOutputTokens: 1_000, models: modelWithWindow(1_050) });
  assert.deepEqual(await tight.prepareTurn(answer), { status: 'refused', reason: 'required_input_overflow' });
  // maxMessages caps only the history before the exchange.
  const capped = await createChatMemory({ ...setup, maxMessages: 0 }).prepareTurn(toolContinuation);
  assert.ok(capped.status === 'ready');
  assert.deepEqual(capped.messages, toolChat.slice(5, 8));
});

test('maxMessages counts messages and keeps a user message with what follows it', async () => {
  // Groups of 1, 4, 4 and 2 messages: a cap keeps the newest whole groups that fit within it.
  for (const [maxMessages, kept] of [[0, 0], [1, 0], [2, 2], [5, 2], [6, 6], [9, 6], [10, 10], [11, 11], [100, 11]]) {
    const prepared = await createChatMemory({ ...setup, maxMessages }).prepareTurn({ ...turn, history: toolChat });
    assert.ok(prepared.status === 'ready');
    assert.deepEqual(prepared.messages.slice(0, -1), toolChat.slice(toolChat.length - kept), `maxMessages ${maxMessages}`);
  }
});

test('binary content counts as the base64 text the AI SDK sends for it', async () => {
  const photo = new Uint8Array(30_000);
  const estimates = [];
  // The same 30,000 bytes as a Uint8Array, its ArrayBuffer, a Buffer and a base64 string, in the message and in history.
  for (const image of [photo, photo.buffer, Buffer.from(photo), Buffer.from(photo).toString('base64')]) {
    /** @type {MemoryMessage} */
    const withPhoto = { role: 'user', content: [{ type: 'image', image }] };
    for (const request of [{ ...turn, history: [], message: withPhoto }, { ...turn, history: [withPhoto, history[1]] }]) {
      const prepared = await createChatMemory(setup).prepareTurn(request);
      assert.ok(prepared.status === 'ready');
      assert.ok(prepared.messages.includes(withPhoto));
      estimates.push(prepared.estimatedInputTokens);
    }
  }
  // 40,000 base64 bytes over 2, whichever form the bytes take.
  assert.deepEqual(new Set(estimates.filter((_, index) => index % 2 === 0)).size, 1);
  assert.deepEqual(new Set(estimates.filter((_, index) => index % 2 === 1)).size, 1);
  assert.ok(estimates[0] > 20_000 && estimates[0] < 20_100, `${estimates[0]}`);
});

test('setup throws a TypeError naming a setting it cannot use', () => {
  const usable = { model, compaction: false, search: false };
  for (const [settings, ...named] of [
    [undefined, 'options'],
    [[], 'options'],
    [{ ...usable, maxMessage: 4 }, 'maxMessage'],
    [{ ...usable, model: '' }, 'model'],
    [{ ...usable, maxMessages: -1 }, 'maxMessages'],
    [{ ...usable, maxMessages: 2.5 }, 'maxMessages'],
    [{ ...usable, maxInputTokens: 0 }, 'maxInputTokens'],
    [{ ...usable, maxOutputTokens: 0 }, 'maxOutputTokens'],
    [{ ...usable, maxOutputTokens: null }, 'maxOutputTokens'],
    [{ ...usable, maxOutputTokens: 1.5 }, 'maxOutputTokens'],
    [{ ...usable, models: {} }, 'models'],
    [{ ...usable, compaction: null }, 'compaction'],
    [{ ...usable, compaction: 'on' }, 'compaction'],
    [{ ...usable, compaction: [] }, 'compaction'],
    [{ ...usable, compaction: { atPercents: 80 } }, 'compaction.atPercents'],
    [{ ...usable, compaction: { atPercent: 0 } }, 'compaction.atPercent'],
    [{ ...usable, compaction: { atPercent: 101 } }, 'compaction.atPercent'],
    [{ ...usable, compaction: { atPercent: 79.5 } }, 'compaction.atPercent'],
    [{ ...usable, compaction: { atPercent: '80' } }, 'compaction.atPercent'],
    [{ ...usable, compaction: { atTokens: 0 } }, 'compaction.atTokens'],
    [{ ...usable, compaction: { atTokens: 1.5 } }, 'compaction.atTokens'],
    [{ ...usable, compaction: { atTokens: Infinity } }, 'compaction.atTokens'],
    [{ ...usable, compaction: { recordCharacters: 0 } }, 'compaction.recordCharacters'],
    [{ ...usable, compaction: { recordCharacters: 12_000.5 } }, 'compaction.recordCharacters'],
    // past 25,600, the old record could fill more than half of one rewrite's read.
    [{ ...usable, compaction: { recordCharacters: 25_601 } }, 'compaction.recordCharacters', '25,600'],
  ]) {
    assert.throws(() => createChatMemory(/** @type {any} */ (settings)), (error) => {
      for (const name of named) assert.ok(error instanceof TypeError && error.message.includes(`${name}`), `${error} names ${name}`);
      return true;
    });
  }
  for (const compaction of [{ atPercent: 1 }, { atPercent: 100 }, { atTokens: 1 }, { recordCharacters: 1 }, { recordCharacters: 25_600 }]) {
    assert.doesNotThrow(() => createChatMemory({ model, compaction, search: false, ...recordParts() }), JSON.stringify(compaction));
  }
});

test('the model lookup runs in prepareTurn: an unknown model or a failed lookup is refused, never thrown', async () => {
  const refusal = { status: 'refused', reason: 'model_unavailable' };
  // Setup never looks the model up, so it stays synchronous and the turn reports what the lookup found.
  assert.deepEqual(await createChatMemory({ ...setup, model: 'nobody/unknown-model' }).prepareTurn(turn), refusal);
  const offline = createModelFacts({ gateway: false, source: async () => { throw new Error('catalog offline'); } });
  assert.deepEqual(await createChatMemory({ ...setup, models: offline }).prepareTurn(turn), refusal);
  /** @type {import('@alysium/rosemary').ModelFactsResolver} */
  const broken = { resolve: () => { throw new Error('lookup failed'); }, refresh: async () => null };
  assert.deepEqual(await createChatMemory({ ...setup, models: broken }).prepareTurn(turn), refusal);
});

test('a turn the front door cannot read is refused as invalid_turn', async () => {
  const memory = createChatMemory(setup);
  const system = { role: 'system', content: 'Be brief.' };
  for (const unreadable of [
    undefined,
    [turn],
    { ...turn, conversationId: '' },
    { ...turn, instructions: 42 },
    { ...turn, history: 'Plan two days in Lisbon.' },
    { ...turn, history: [...history, { role: 'robot', content: 'beep' }] },
    { ...turn, message: undefined },
    // The system prompt goes in instructions: AI SDK 7 refuses a system message among the messages.
    { ...turn, history: [system, ...history] },
    { ...turn, message: system },
    // The estimate reads each message as JSON, which can't hold a BigInt.
    { ...turn, message: { role: 'user', content: 10n } },
  ]) {
    assert.deepEqual(await memory.prepareTurn(/** @type {any} */ (unreadable)), { status: 'refused', reason: 'invalid_turn' });
  }
});

test('without a models resolver, each memory makes its own once: a stale Gateway copy is fetched once, not every turn', async (t) => {
  let fetches = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    fetches++;
    return Response.json(modelList);
  });
  // Long after the date of the copy the package ships, so the first lookup starts a background refresh.
  t.mock.method(Date, 'now', () => Date.parse('2099-01-01T00:00:00Z'));
  const memory = createChatMemory({ model, compaction: false, search: false });
  for (let count = 0; count < 3; count++) assert.equal((await memory.prepareTurn(turn)).status, 'ready');
  assert.equal(fetches, 1);
});

test('the Recent example prepares a turn with the current question', () => {
  const example = fileURLToPath(new URL('../examples/recent.mjs', import.meta.url));
  const offline = pathToFileURL(fileURLToPath(new URL('./fixtures/offline-gateway-fetch.mjs', import.meta.url))).href;
  const run = spawnSync(process.execPath, ['--import', offline, example], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /status: 'ready'/);
  assert.match(run.stdout, /maxInputTokens: 1000000/);
  assert.match(run.stdout, /content: 'Swap the days\.'/);
});

test('the offline quickstart shows the record, recent messages and verified quote in the getting started guide', () => {
  const guide = readFileSync(new URL('../docs/getting-started.md', import.meta.url), 'utf8');
  const output = guide.match(/```text\r?\n([\s\S]*?)```/)?.[1];
  assert.ok(output, 'expected output in the guide');
  const file = fileURLToPath(new URL('../examples/quickstart.mjs', import.meta.url));
  const run = spawnSync(process.execPath, [file], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), output.trim().replaceAll('\r\n', '\n'));
});

test('the getting started script sends the full short history and appends the new question once', () => {
  const guide = readFileSync(new URL('../docs/getting-started.md', import.meta.url), 'utf8');
  const section = guide.split('## 3. Prepare a turn')[1];
  const code = section?.match(/```js\r?\n([\s\S]*?)```/)?.[1];
  const output = section?.match(/```text\r?\n([\s\S]*?)```/)?.[1];
  assert.ok(code && output, 'turn.mjs and its output');
  const run = spawnSync(process.execPath, ['--input-type=module'], {
    cwd: fileURLToPath(new URL('../', import.meta.url)), input: code, encoding: 'utf8', timeout: 10_000,
  });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), output.trim().replaceAll('\r\n', '\n'));
  assert.equal(run.stdout.trim().split('\n').length, 7);
  assert.match(run.stdout, /Your booking code is R-17\./);
  assert.ok(run.stdout.trim().endsWith('What was my booking code?'));
});

test("the AI SDK quickstart, with a stand-in for generateText and a record due sooner: each turn sends the chat so far, and compact() gets the whole chat with the reply", async () => {
  const guide = readFileSync(new URL('../docs/ai-sdk.md', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  const code = guide.match(/## Quickstart\n[\s\S]*?```js\nimport \{ createChatMemory \} from '@alysium\/rosemary';\nimport \{ generateText \} from 'ai';\n([\s\S]*?)```/)?.[1];
  assert.ok(code, 'the guide includes the AI SDK 7 quickstart');
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  assert.ok(readme.includes(code), 'the README runs the same AI SDK 7 example as the guide');
  /** @type {any[]} */
  const calls = [];
  /** @type {string[]} */
  const printed = [];
  /** @type {[import('@alysium/rosemary').CompactRequest, Promise<import('@alysium/rosemary').CompactResult>][]} */
  const jobs = [];
  // generateText's stand-in: a chat call answers with a numbered reply, and a summary call quotes each user message.
  const generateText = async (/** @type {any} */ request) => {
    calls.push(request);
    if (request.prompt === undefined) {
      const text = `Reply ${calls.filter((call) => call.prompt === undefined).length}`;
      return { text, steps: [{ text, finishReason: 'stop', toolCalls: [] }], responseMessages: [{ role: 'assistant', content: text }] };
    }
    /** @type {{ units: { source?: { id: string; speaker: string; text: string } }[] }} */
    const input = JSON.parse(request.prompt);
    const entries = input.units.flatMap(({ source }) => (source?.speaker === 'visitor' ? [source] : []))
      .map(({ id: sourceId, speaker, text: quote }) => ({ category: 'goal', claim: { text: quote, citations: [
        { sourceId, speaker, quote, startByte: 0, endByte: Buffer.byteLength(quote) }] } }));
    return { text: JSON.stringify({ schemaVersion: 'continuity-record-v1', entries }), finishReason: 'stop' };
  };
  // The shipped model list, never refreshed; and a record due at 60 tokens, so the second turn runs the compact() line.
  const offlineMemory = (/** @type {import('@alysium/rosemary').MemoryOptions} */ options) => {
    assert.equal(options.maxOutputTokens, 8_192);
    assert.equal(options.search, undefined);
    assert.equal(options.compaction, undefined);
    assert.ok(options.searchIndex);
    const memory = createChatMemory(/** @type {import('@alysium/rosemary').MemoryOptions} */ ({ ...options, models, compaction: { atTokens: 60 } }));
    return { ...memory, compact: (/** @type {import('@alysium/rosemary').CompactRequest} */ request) => {
      const job = memory.compact(request);
      jobs.push([request, job]);
      return job;
    } };
  };
  await new AsyncFunction('createChatMemory', 'generateText', 'console', code)(offlineMemory, generateText, { log: (/** @type {string} */ text) => printed.push(text) });

  assert.deepEqual(printed, ['Reply 1', 'Reply 2']);
  const question = { role: 'user', content: 'Plan two days in Lisbon.' };
  const chat = [question, { role: 'assistant', content: 'Reply 1' }, { role: 'user', content: 'Swap the days.' }, { role: 'assistant', content: 'Reply 2' }];
  // Each turn sends the chat so far and the new message, with the instructions beside them and the turn's tools.
  const answers = calls.filter(({ prompt }) => prompt === undefined);
  assert.equal(answers.length, 2);
  for (const [i, answer] of answers.entries()) {
    assert.equal(answer.model, 'anthropic/claude-haiku-5.5');
    assert.equal(answer.maxOutputTokens, 8_192);
    assert.equal(answer.instructions, 'You plan trips.');
    assert.deepEqual(answer.messages, chat.slice(0, 1 + 2 * i));
    assert.equal(typeof answer.tools.search_conversation?.execute, 'function');
    assert.equal(answer.stopWhen({ steps: [{}, {}] }), false);
    assert.equal(answer.stopWhen({ steps: [{}, {}, {}] }), true);
  }
  // The second turn's record job got the whole chat with its reply, and wrote the record through the summary model.
  const [request, job] = /** @type {[import('@alysium/rosemary').CompactRequest, Promise<import('@alysium/rosemary').CompactResult>]} */ (jobs.at(-1));
  assert.deepEqual(request, { conversationId: 'lisbon-trip', history: chat });
  assert.equal((await job).status, 'saved');
  assert.ok(calls.some(({ prompt, model: summaryModel }) => prompt !== undefined && summaryModel === 'anthropic/claude-haiku-5.5'));
  await Promise.all(jobs.map(([, each]) => each));
});

/** Compaction left on, as it is by default. */
const compacting = { model, search: /** @type {const} */ (false), models, ...recordParts() };

test('before a first record, a compaction turn sends what a Recent turn sends and reports the window', async () => {
  for (const request of [turn, { ...turn, history: toolChat }, toolContinuation]) {
    for (const maxMessages of [undefined, 0, 2, 6]) {
      const recent = await createChatMemory({ ...setup, maxMessages }).prepareTurn(request);
      const prepared = await createChatMemory({ ...compacting, maxMessages }).prepareTurn(request);
      assert.ok(recent.status === 'ready' && prepared.status === 'ready');
      assert.equal(prepared.messages.length, recent.messages.length);
      prepared.messages.forEach((sent, index) => assert.equal(sent, recent.messages[index]));
      assert.equal(prepared.estimatedInputTokens, recent.estimatedInputTokens);
      assert.equal(prepared.maxInputTokens, recent.maxInputTokens);
      // A short chat is far from the threshold. With compaction off, nothing is due and there is no window to report.
      assert.equal(prepared.recordDue, false);
      assert.equal(prepared.compactionWindow?.due, false);
      assert.equal(recent.recordDue, false);
      assert.equal(recent.compactionWindow, undefined);
    }
  }
});

test("a record is due at 80% of Haiku 5.5's hard limit by default, or sooner at atPercent or atTokens, whichever comes first", async () => {
  // No reply reserve or price cap unless requested.
  const haiku = /** @type {const} */ ({
    target: null, percentOfLimit: 80, hardLimitTokens: 1_000_000, hardLimitSetBy: 'model_limit', thresholdTokens: 800_000, setBy: 'percent', raisedFrom: null,
  });
  for (const [settings, expected] of /** @type {const} */ ([
    [{}, haiku],
    [{ maxOutputTokens: 4_096 }, { ...haiku, hardLimitTokens: 995_904, thresholdTokens: 796_723 }],
    [{ maxInputTokens: 100_000 }, { ...haiku, hardLimitTokens: 100_000, hardLimitSetBy: 'host_budget', thresholdTokens: 80_000 }],
    [{ maxInputTokens: 1_001_000 }, haiku],
    [{ compaction: { atPercent: 50 } }, { ...haiku, percentOfLimit: 50, thresholdTokens: 500_000 }],
    [{ compaction: { atTokens: 400_000 } }, { ...haiku, target: 400_000, thresholdTokens: 400_000, setBy: 'target' }],
    [{ compaction: { atPercent: 30, atTokens: 400_000 } }, { ...haiku, target: 400_000, percentOfLimit: 30, thresholdTokens: 300_000 }],
    [{ compaction: { atTokens: 50_000 }, maxInputTokens: 100_000 },
      { ...haiku, target: 50_000, hardLimitTokens: 100_000, hardLimitSetBy: 'host_budget', thresholdTokens: 50_000, setBy: 'target' }],
    // At 100% a record is due only at the hard limit. A target past the hard limit never applies.
    [{ compaction: { atPercent: 100 } }, { ...haiku, percentOfLimit: 100, thresholdTokens: 1_000_000, setBy: 'hard_limit' }],
    [{ compaction: { atTokens: 2_000_000 } }, { ...haiku, target: 2_000_000 }],
  ])) {
    const prepared = await createChatMemory({ ...compacting, ...settings }).prepareTurn(turn);
    assert.ok(prepared.status === 'ready' && prepared.compactionWindow);
    const { estimatedConversationTokens, due, ...report } = prepared.compactionWindow;
    assert.deepEqual(report, expected, JSON.stringify(settings));
    assert.deepEqual([due, prepared.recordDue], [false, false]);
  }
});

test('recordDue is true once the whole conversation reaches the threshold, counting the messages maxMessages leaves out', async () => {
  const chat = { ...turn, history: toolChat };
  // With no cap and room to spare, a turn sends everything, so its estimate is the whole conversation's: the
  // instructions, the message and all of the history.
  const everything = await createChatMemory(setup).prepareTurn(chat);
  assert.ok(everything.status === 'ready' && everything.messages.length === toolChat.length + 1);
  const whole = everything.estimatedInputTokens;
  for (const [atTokens, due] of /** @type {[number, boolean][]} */ ([[whole - 1, true], [whole, true], [whole + 1, false]])) {
    const prepared = await createChatMemory({ ...compacting, maxMessages: 2, compaction: { atTokens } }).prepareTurn(chat);
    assert.ok(prepared.status === 'ready' && prepared.compactionWindow);
    // The cap sends the newest 2 messages, the message and the instructions, yet the whole conversation counts.
    assert.equal(prepared.messages.length, 3);
    assert.ok(prepared.estimatedInputTokens < whole);
    assert.equal(prepared.compactionWindow.estimatedConversationTokens, whole);
    assert.deepEqual([prepared.compactionWindow.setBy, prepared.compactionWindow.due, prepared.recordDue], ['target', due, due], `atTokens ${atTokens}`);
  }
});

test('atTokens is a soft target: past it a turn sends what it sends with compaction off, and only maxInputTokens caps that', async () => {
  // The long chat is past a 50,000 target with room to spare, then past the 100,000 hard limit too.
  for (const maxInputTokens of [undefined, 100_000]) {
    const request = { ...turn, history: longChat };
    const recent = await createChatMemory({ ...setup, maxInputTokens }).prepareTurn(request);
    const prepared = await createChatMemory({ ...compacting, maxInputTokens, compaction: { atTokens: 50_000 } }).prepareTurn(request);
    assert.ok(recent.status === 'ready' && prepared.status === 'ready' && prepared.compactionWindow);
    assert.equal(prepared.messages.length, recent.messages.length);
    prepared.messages.forEach((sent, index) => assert.equal(sent, recent.messages[index]));
    assert.equal(prepared.estimatedInputTokens, recent.estimatedInputTokens);
    assert.equal(prepared.recordDue, true);
    assert.ok((prepared.compactionWindow.estimatedConversationTokens ?? 0) > 200_000);
  }
});

test('a chat past the hard limit still gets a ready turn, with the newest messages that fit and a record due', async () => {
  const prepared = await createChatMemory({ ...compacting, maxInputTokens: 100_000 }).prepareTurn({ ...turn, history: longChat });
  assert.ok(prepared.status === 'ready' && prepared.compactionWindow);
  assert.deepEqual(prepared.messages, [...longChat.slice(-8), message]);
  assert.ok(prepared.estimatedInputTokens <= 100_000);
  assert.ok((prepared.compactionWindow.estimatedConversationTokens ?? 0) > prepared.compactionWindow.hardLimitTokens);
  assert.deepEqual([prepared.compactionWindow.thresholdTokens, prepared.recordDue], [80_000, true]);
});

test('maxMessages raises a low atTokens before any record exists, and the report says so', async () => {
  const chat = { ...turn, history: toolChat };
  // The instructions and the message alone are 54 tokens, under a 150-token target, so without a cap the target holds.
  const uncapped = await createChatMemory({ ...compacting, compaction: { atTokens: 150 } }).prepareTurn(chat);
  assert.ok(uncapped.status === 'ready' && uncapped.compactionWindow);
  const { thresholdTokens, setBy, raisedFrom } = uncapped.compactionWindow;
  assert.deepEqual([thresholdTokens, setBy, raisedFrom, uncapped.recordDue], [150, 'target', null, true]);
  // The newest 6 messages, which a record would keep beside it, already pass the target (332 tokens with the
  // instructions and the message). It would be due on every turn, so it is raised to the percentage.
  const capped = await createChatMemory({ ...compacting, maxMessages: 6, compaction: { atTokens: 150 } }).prepareTurn(chat);
  assert.ok(capped.status === 'ready' && capped.compactionWindow);
  const raised = capped.compactionWindow;
  assert.deepEqual([raised.thresholdTokens, raised.setBy, raised.raisedFrom, raised.target, capped.recordDue], [800_000, 'percent', 'target', 150, false]);
});

test("with compaction and search on, after compact() a turn sends the record, offers search, and equals the low-level guide's direct call", async () => {
  const venues = data.cases.find(({ id }) => id === 'return-both-with-separate-citations');
  assert.ok(venues);
  // The synthetic chat, oldest first, as AI SDK messages.
  /** @type {MemoryMessage[]} */
  const chat = Object.values(data.messages).filter((entry) => !entry.conversation).sort((a, b) => a.position - b.position)
    .map(({ speaker, text }) => ({ role: speaker === 'visitor' ? 'user' : 'assistant', content: text }));
  /** @type {Map<string, import('@alysium/rosemary').MemorySavedRecord>} */
  const records = new Map();
  /** @type {import('@alysium/rosemary').MemoryRecordStore} */
  const store = {
    get: async (id) => records.get(id) ?? null,
    save: async ({ conversationId, expectedCoveredThrough, ...saved }) =>
      (records.get(conversationId)?.coveredThrough ?? 0) === expectedCoveredThrough && Boolean(records.set(conversationId, saved)),
  };
  /** @type {import('@alysium/rosemary').MemoryGenerate} */
  const generate = async () => ({ text: '{"schemaVersion":"continuity-record-v1","entries":[]}', finishReason: 'stop' });
  const contextWindowTokens = 100_000;
  const memory = createChatMemory({ model: 'fixture/answer', models: modelWithWindow(contextWindowTokens), maxOutputTokens: 1_000, maxMessages: 2,
    compaction: { verbatimUserTokens: 0 }, store, generate, searchIndex: createHost(venues).ports });
  assert.deepEqual(await memory.compact({ conversationId: data.conversation, history: chat }),
    { status: 'saved', coveredThrough: 8, usage: { calls: 1, inputTokens: null, outputTokens: null } });

  const request = { conversationId: data.conversation, instructions: 'You keep the exhibition log.', history: chat, message: { role: 'user', content: venues.question } };
  const prepared = await memory.prepareTurn(/** @type {import('@alysium/rosemary').PrepareTurnRequest} */ (request));
  const { plan, messages } = await planDirectly(/** @type {import('@alysium/rosemary').PrepareTurnRequest} */ (request),
    { contextWindowTokens, maxMessages: 2, searchRoom: 4_845, saved: records.get(data.conversation) });
  assert.ok(prepared.status === 'ready' && plan.status === 'ready' && plan.mode === 'compaction' && messages);
  assertSameMessages(prepared.messages, messages, true);
  assert.deepEqual(prepared.messages.slice(1), [...chat.slice(-2), request.message]);
  assert.equal(prepared.estimatedInputTokens, plan.estimatedInputTokens);
  assert.deepEqual(prepared.compactionWindow, plan.compactionWindow);

  // The tool still finds a quote from message 4, which the record folded.
  const search = prepared.tools.search_conversation;
  assert.ok(search);
  const found = await search.execute({ query: venues.question });
  assert.ok(found.status === 'verified');
  assert.ok(found.passages.some(({ citation }) => citation.messageId === 'spring-reply' && citation.sequence === 4));
});
