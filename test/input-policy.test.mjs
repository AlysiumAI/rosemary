import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createChatMemory, createModelFacts } from '@alysium/rosemary';
import { boundRecord } from './fixtures/bound-record.mjs';

const model = 'lab';
const options = {
  model, models: createModelFacts({ gateway: false, models: { lab: {
    contextWindowTokens: 200_000, priceStep: { state: 'threshold', threshold: 100_001 },
  } } }),
  compaction: /** @type {const} */ (false), search: /** @type {const} */ (false),
};
const user = /** @param {string} content */ content => ({ role: /** @type {const} */ ('user'), content });
const request = { conversationId: 'shop', history: [], message: user('confirm') };
const route = /** @type {const} */ ({
  modelId: model, routeId: 'shop', version: 'v3', contextWindowTokens: 200_000,
  priceVersion: 'rates-1', priceStep: { state: 'threshold', threshold: 100_001 },
});
/** @param {number} tokens */
const exact = tokens => ({ kind: /** @type {const} */ ('exact'), uncachedTokens: tokens, cacheReadTokens: 0, cacheWriteTokens: 0 });

test('strict planning reports only the reply space the app explicitly reserves', async () => {
  for (const [settings, reserve, available] of /** @type {const} */ ([
    [{}, 0, 8_192],
    [{ maxOutputTokens: 1_024 }, 1_024, 7_168],
  ])) {
    const memory = createChatMemory({ ...options, ...settings, economics: {
      route: { ...route, contextWindowTokens: 8_192 }, maxInputTokens: 10_000,
      countInput: candidate => {
        assert.equal(candidate.maxOutputTokens, reserve);
        return exact(7_500);
      },
    } });
    const result = await memory.prepareTurn(request);
    assert.equal(result.inputPlan?.maxInputTokens, available);
    assert.equal(result.status === 'ready' ? 'ready' : result.reason, reserve ? 'required_input_overflow' : 'ready');
  }
});

test('the shop stops at the last base-tier token while the unrestricted coach keeps the original plan', async () => {
  const coach = createChatMemory(options);
  const shop = createChatMemory({ ...options, economics: {
    route, baseTierOnly: true, countInput: ({ messages }) => exact(String(messages[0].content).length / 2 + 19),
  } });
  for (const tokens of [79_999, 80_000, 80_001, 99_999, 100_000, 100_001]) {
    const turn = { ...request, message: user('x'.repeat(2 * (tokens - 19))) };
    const control = await coach.prepareTurn(turn);
    assert.ok(control.status === 'ready');
    assert.equal(control.estimatedInputTokens, tokens);
    assert.equal('inputPlan' in control, false);
    const result = await shop.prepareTurn(turn);
    assert.equal(result.inputPlan?.maxInputTokens, 100_000);
    assert.equal(result.inputPlan?.verifiedInputTokens, tokens);
    assert.equal(result.status === 'ready' ? 'ready' : result.reason, tokens <= 100_000 ? 'ready' : 'required_input_overflow');
    const capped = await coach.prepareTurn({ ...turn, economics: { route, maxInputTokens: 80_000, countInput: () => exact(tokens) } });
    assert.equal(capped.status === 'ready' ? 'ready' : capped.reason, tokens <= 80_000 ? 'ready' : 'required_input_overflow');
  }
});

test('fit repeats the count after dropping whole exchanges, preserving the latest action and all current tools', async () => {
  const instructions = 'Only prepare drafts.';
  const history = [user('Ship to Montréal ' + '旧'.repeat(300)), { role: /** @type {const} */ ('assistant'), content: 'old' },
    user('Correction: draft only for 東京'), { role: /** @type {const} */ ('assistant'), content: 'OK' }];
  const message = user('Continue');
  const turn = { ...request, instructions, history, message };
  const shop = createChatMemory({ ...options, economics: {
    route, maxInputTokens: 100,
    countInput: candidate => {
      if (candidate.instructions !== instructions) throw Error('instructions missing');
      return exact(Buffer.byteLength(instructions + candidate.messages.map(m => m.content).join('')));
    },
  } });
  const control = await createChatMemory(options).prepareTurn(turn);
  const fitted = await shop.prepareTurn(turn);
  assert.ok(control.status === 'ready' && fitted.status === 'ready');
  const action = /** @param {typeof control.messages} messages */ messages =>
    String(messages.at(-3)?.content).includes('draft only') ? 'draft' : 'stop';
  assert.equal(action(control.messages), 'draft');
  assert.equal(action(fitted.messages), 'draft');
  assert.deepEqual(fitted.messages, [...history.slice(2), message]);
  assert.equal(fitted.inputPlan?.omitted.historyMessages, 2);
  assert.equal(fitted.inputPlan?.verifiedInputTokens, Buffer.byteLength(instructions + 'Correction: draft only for 東京OKContinue'));
  /** @type {import('@alysium/rosemary').PrepareTurnRequest} */
  const followup = { ...turn, history: [...history, message, { role: 'assistant', content: 'call #1' }] };
  const result = { role: /** @type {const} */ ('tool'), content: 'result #1' };
  const small = await shop.prepareTurn({ ...followup, message: result });
  assert.ok(small.status === 'ready');
  assert.deepEqual(small.messages.slice(-3), [message, followup.history.at(-1), result]);
  const large = await shop.prepareTurn({ ...followup, message: { ...result, content: '📦'.repeat(30) } });
  assert.ok(large.status === 'refused' && large.reason === 'required_input_overflow');
  assert.doesNotMatch(JSON.stringify(large), /📦|draft|Continue/);
});

test('strict plans count the verified record, recent correction, nonduplicate quotes and search definition together', async () => {
  const history = [user('Pack the map.'), { role: /** @type {const} */ ('assistant'), content: 'The atlas has a blue cover.' },
    user('Only pack the Friday edition.'), user('Correction, use Saturday.')];
  const turn = { ...request, history, message: user('Find the atlas details?') };
  const saved = boundRecord(turn, { coveredThrough: 3, record: JSON.stringify({ record: {
    schemaVersion: 'continuity-record-v1', frame: 'user_data', tainted: false,
    entries: [{ category: 'goal', claim: { text: 'Pack the map', tainted: false, citations: [
      { sourceId: '1', speaker: 'visitor', sequence: 1, startByte: 0, endByte: 12, quote: 'Pack the map', tainted: false },
    ] } }],
  } }) });
  const sources = [2, 3].map(sequence => {
    const text = history[sequence - 1].content;
    return { conversationId: turn.conversationId, sequence, text, messageId: String(sequence), revision: 'v1',
      speaker: sequence === 2 ? /** @type {const} */ ('agent') : /** @type {const} */ ('visitor'),
      startByte: 0, endByte: Buffer.byteLength(text) };
  });
  /** @type {import('@alysium/rosemary').ConversationSearchPorts} */
  const searchIndex = { matches: 'meaning', searchCandidates: async () => sources,
    readSource: async ({ messageId }) => sources.find(s => s.messageId === messageId) ?? null };
  const config = { model, models: options.models, store: { get: async () => saved, save: async () => false },
    generate: async () => assert.fail(), searchIndex };
  /** @param {number} maxInputTokens @param {boolean} [beforeAnswer] */
  async function prepare(maxInputTokens, beforeAnswer = true, verbatimUserTokens = 12_000) {
    const memory = createChatMemory({ ...config, compaction: { verbatimUserTokens }, search: { beforeAnswer }, economics: {
      route, maxInputTokens, countInput: ({ messages, searchTool }) => exact(Buffer.byteLength(JSON.stringify(messages)) + Buffer.byteLength(searchTool ?? '')),
    } });
    const result = await memory.prepareTurn(turn);
    assert.ok(result.status === 'ready' && result.inputPlan && result.tools.search_conversation && result.compactionWindow);
    assert.equal(result.messages.at(-1), turn.message);
    assert.ok(result.inputPlan.verifiedInputTokens && result.inputPlan.verifiedInputTokens <= maxInputTokens);
    assert.ok(result.inputPlan.verifiedInputTokens > Buffer.byteLength(JSON.stringify(result.messages)));
    return { ...result, plan: result.inputPlan };
  }
  const full = await prepare(20_000);
  assert.match(String(full.messages[0].content), /userHistory.*Friday/);
  assert.equal(full.messages[1], history[3]);
  assert.match(String(full.messages[2].content), /blue cover/);
  assert.equal(JSON.stringify(full.messages).match(/Friday/g)?.length, 1);
  // The turn says it sends the record, quotes included, and leaves the 3 messages it covers out.
  assert.deepEqual(full.record, { coveredThrough: 3, estimatedTokens: Math.ceil(Buffer.byteLength(JSON.stringify(full.messages[0])) / 2) + 4 });
  assert.equal(full.omittedMessages, 3);
  assert.equal(full.omittedMessages, full.plan.omitted.historyMessages);
  const toolOnly = await prepare(20_000, false);
  const bare = await prepare(20_000, false, 0);
  assert.equal(full.compactionWindow?.estimatedConversationTokens, bare.plan.verifiedInputTokens);
  assert.equal(toolOnly.compactionWindow?.estimatedConversationTokens, bare.plan.verifiedInputTokens);
  assert.ok(Number(full.plan.verifiedInputTokens) > Number(bare.plan.verifiedInputTokens));
  const fewerQuotes = await prepare(Number(toolOnly.plan.verifiedInputTokens) - 1, false);
  assert.equal(fewerQuotes.plan.omitted.originalWording, true);
  assert.match(String(fewerQuotes.messages[0].content), /Friday/);
  assert.equal(fewerQuotes.messages[1], history[3]);
  const trimmed = await prepare(Number(toolOnly.plan.verifiedInputTokens));
  assert.deepEqual(trimmed.messages, toolOnly.messages);
  assert.equal(trimmed.plan.omitted.retrievedEvidence, true);
  assert.equal(trimmed.tools.search_conversation?.usage.resultBytes, 0);
  const recent = await prepare(1_600);
  assert.equal(recent.plan.omitted.checkpoint, true);
  assert.ok(recent.messages.includes(history[3]));
  assert.equal(recent.record, null);
  assert.equal(recent.omittedMessages, recent.plan.omitted.historyMessages);
});

test('route changes rebind the threshold, output allowance and disjoint cache components without relaxing the instance', async () => {
  const countInput = () => ({ kind: /** @type {const} */ ('upper_bound'), uncachedTokens: 1, cacheReadTokens: 55, cacheWriteTokens: 4 });
  const shop = createChatMemory({ ...options, maxOutputTokens: 10, economics: { route, maxInputTokens: 80_000, baseTierOnly: true, countInput } });
  const other = { ...route, routeId: 'regional', version: 'v4', priceVersion: 'rates-2',
    contextWindowTokens: 90, priceStep: { state: /** @type {const} */ ('threshold'), threshold: 61 } };
  /** @param {import('@alysium/rosemary').MemoryInputRoute} active */
  const run = active => shop.prepareTurn({ ...request, economics: { route: active, countInput, maxInputTokens: 120_000 } });
  const at = await run(other);
  assert.ok(at.status === 'ready' && at.inputPlan);
  assert.equal(at.inputPlan.modelInputTokens, 80);
  assert.equal(at.inputPlan.callerInputTokens, 80_000);
  assert.equal(at.inputPlan.baseTierInputTokens, 60);
  assert.equal(at.inputPlan.verifiedInputTokens, 60);
  assert.equal(at.inputPlan.count?.kind, 'upper_bound');
  assert.notEqual(at.inputPlan.estimatedInputTokens, 60);
  const smaller = await run({ ...other, contextWindowTokens: 69 });
  assert.ok(smaller.status === 'refused' && smaller.reason === 'required_input_overflow');
  assert.equal(smaller.inputPlan?.maxInputTokens, 59);
  const changed = await run({ ...other, modelId: 'other' });
  assert.ok(changed.status === 'refused' && changed.reason === 'route_unavailable');
  const flat = await run({ ...other, priceStep: { state: 'none_published' } });
  assert.ok(flat.status === 'ready' && flat.maxInputTokens === 80);
  const next = await shop.prepareTurn(request);
  assert.ok(next.status === 'ready' && next.maxInputTokens === 80_000);
  const larger = await run(route);
  assert.ok(larger.status === 'ready' && larger.maxInputTokens === 80_000);
  const tighter = await createChatMemory({ ...options, maxInputTokens: 35 }).prepareTurn({
    ...request, economics: { route, baseTierOnly: true, countInput },
  });
  assert.ok(tighter.status === 'refused' && tighter.inputPlan?.maxInputTokens === 35);
});

test('missing and invalid facts, failed recounts and estimates never satisfy a strict policy', async () => {
  const memory = createChatMemory({ ...options, countTokens: () => 1 });
  const policy = { route, baseTierOnly: true, countInput: () => exact(1) };
  /** @param {unknown} economics @param {string} reason */
  async function refused(economics, reason) {
    const result = await memory.prepareTurn({ ...request, history: [user('private')], economics: /** @type {import('@alysium/rosemary').MemoryInputPolicy} */ (economics) });
    assert.ok(result.status === 'refused');
    assert.equal(result.reason, reason);
    assert.doesNotMatch(JSON.stringify(result), /private|confirm/);
    if (result.inputPlan) assert.equal(result.inputPlan.verifiedInputTokens, null);
  }
  await refused({ ...policy, route: undefined }, 'route_unavailable');
  await refused({ ...policy, route: { ...route, version: '' } }, 'route_unavailable');
  await refused({ ...policy, route: { ...route, priceVersion: '' } }, 'price_unavailable');
  await refused({ ...policy, route: { ...route, priceStep: { state: 'unknown' } } }, 'price_unavailable');
  await refused({ ...policy, maxInputTokens: 0 }, 'invalid_input_policy');
  await refused({ ...policy, maxInputTokens: null }, 'invalid_input_policy');
  await refused({ ...policy, countInput: undefined }, 'input_count_unavailable');
  for (const count of [1, exact(0), exact(-1), exact(1.5), { ...exact(1), kind: 'estimated' },
    { ...exact(1), cacheReadTokens: undefined }, { ...exact(Number.MAX_SAFE_INTEGER), cacheWriteTokens: 1 }]) {
    await refused({ ...policy, countInput: () => count }, 'input_count_unavailable');
  }
  let n = 0;
  await refused({ ...policy, countInput: async () => {
    if (n++) throw Error('private');
    return exact(150_000);
  } }, 'input_count_unavailable');
  assert.equal(n, 2);
  await refused({ ...policy, get route() { throw Error('private'); } }, 'invalid_input_policy');
});

test('a later revision or message mutation during the counter invalidates the prepared plan', async () => {
  const message = user('keep me');
  const result = await createChatMemory(options).prepareTurn({ ...request, message, economics: {
    route, maxInputTokens: 50, countInput: () => {
      message.content = 'altered';
      return exact(1);
    },
  } });
  assert.deepEqual(result, { status: 'refused', reason: 'invalid_turn' });
  let revision = 'v1';
  const editable = createChatMemory({ ...options, store: {
    get: async () => null, save: async () => false, getHistoryRevision: async () => revision,
  } });
  const stale = await editable.prepareTurn({ ...request, historyRevision: revision, economics: {
    route, baseTierOnly: true, countInput: () => {
      revision = 'v2';
      return exact(1);
    },
  } });
  assert.deepEqual(stale, { status: 'refused', reason: 'invalid_turn' });
});

test('the per-turn cap also sizes the recent tail for compaction without granting writer admission', async () => {
  // The full turn reaches 480. The kept tail by itself fits below the 400 trigger.
  const economics = { route, maxInputTokens: 500,
    countInput: (/** @type {import('@alysium/rosemary').MemoryInputCandidate} */ { messages }) => exact(messages.length === 3 ? 480 : 48) };
  const memory = createChatMemory({ ...options, compaction: true,
    store: { get: async () => null, save: async () => false },
    generate: async () => assert.fail('writer was not admitted'),
    summaryCalls: { approve: () => false, report: () => assert.fail() },
  });
  const history = [user('early '.repeat(140)), user('keep this')];
  const turn = await memory.prepareTurn({ ...request, history, economics });
  assert.ok(turn.status === 'ready' && turn.recordDue);
  const result = await memory.compact({ conversationId: request.conversationId, history, economics });
  assert.ok(result.status === 'failed' && result.reason === 'admission_refused');
  assert.equal(result.usage.calls, 0);
});

test('a capped turn rechecks a projected correction outside the saved prefix and the recent window', async () => {
  const history = ['Budget is 20.', 'Budget is 30.', 'Budget is 40.', 'Prepare a draft.']
    .flatMap(value => [user(value), { role: /** @type {const} */ ('assistant'), content: 'Okay.' }]);
  const turn = { ...request, history };
  /** @param {number} sequence */
  function claim(sequence) {
    const text = String(history[sequence - 1].content);
    return { text, tainted: false, citations: [{ sourceId: String(sequence), sequence, speaker: 'visitor',
      startByte: 0, endByte: Buffer.byteLength(text), quote: text, tainted: false }] };
  }
  const saved = boundRecord(turn, { coveredThrough: 4, record: JSON.stringify({ record: {
    schemaVersion: 'continuity-record-v1', frame: 'user_data', tainted: false,
    entries: [{ category: 'correction', prior: claim(1), latest: claim(3) }],
  } }) });
  let change = false;
  const memory = createChatMemory({
    model, models: options.models, search: false, maxMessages: 2, compaction: { verbatimUserTokens: 0 },
    store: { get: async () => saved, save: async () => false }, generate: async () => assert.fail(),
    economics: { route, maxInputTokens: 8_000, countInput: ({ messages }) => {
      if (change) history[4] = user('Budget is 50.');
      return exact(Buffer.byteLength(JSON.stringify(messages)));
    } },
  });
  const first = await memory.prepareTurn(turn);
  assert.ok(first.status === 'ready' && first.inputPlan);
  assert.ok(!first.messages.includes(history[4]));
  assert.match(String(first.messages[0].content), /Budget is 40/);
  change = true;
  assert.deepEqual(await memory.prepareTurn(turn), { status: 'refused', reason: 'invalid_turn' });
});

test('strict planning signals on the whole conversation before fitting a smaller suffix', async () => {
  const tierRoute = { ...route, priceStep: { ...route.priceStep, threshold: 10_001 } };
  for (const cap of [{ maxInputTokens: 10_000 }, { baseTierOnly: /** @type {const} */ (true) }]) {
    let counts = 0;
    const memory = createChatMemory({ ...options, compaction: true,
      store: { get: async () => null, save: async () => false }, generate: async () => assert.fail('no inline writer'),
      economics: { ...cap, route: tierRoute, countInput: ({ messages }) => {
        counts++;
        return exact(Buffer.byteLength(JSON.stringify(messages)));
      } },
    });
    const message = user('go');
    const reply = { role: /** @type {const} */ ('assistant'), content: 'ok' };
    const framing = Buffer.byteLength(JSON.stringify([user(''), reply, message]));
    for (const total of [7_999, 8_000, 8_001, 10_000, 10_001, 15_975]) {
      counts = 0;
      const history = [user('x'.repeat(total - framing)), reply];
      const turn = await memory.prepareTurn({ ...request, history, message });
      assert.ok(turn.status === 'ready' && turn.compactionWindow && turn.inputPlan);
      assert.equal(turn.recordDue, total >= 8_000, 'pre-trim count ' + total);
      assert.equal(turn.compactionWindow.due, turn.recordDue);
      assert.equal(turn.compactionWindow.thresholdTokens, 8_000);
      assert.equal(turn.compactionWindow.estimatedConversationTokens, total);
      assert.equal(turn.inputPlan.verifiedInputTokens, Buffer.byteLength(JSON.stringify(turn.messages)));
      assert.equal(turn.inputPlan.omitted.historyMessages, total <= 10_000 ? 0 : 2);
      assert.equal(counts, total < 8_000 ? 1 : 2, 'reuse the pre-fit count and measure the floor only at the threshold');
    }
  }
});

test('strict scheduling counts search framing and older exchanges outside maxMessages', async () => {
  const history = [user('x'.repeat(3_000)), user('keep')];
  let observed = 0;
  const memory = createChatMemory({ ...options, maxMessages: 1, compaction: { atTokens: 3_000 },
    store: { get: async () => null, save: async () => false }, generate: async () => assert.fail(),
    search: { beforeAnswer: false },
    searchIndex: { matches: 'meaning', searchCandidates: async () => [], readSource: async () => null },
    economics: { route, maxInputTokens: 10_000, countInput: ({ messages, searchTool }) => {
      assert.ok(searchTool);
      const total = Buffer.byteLength(JSON.stringify(messages)) + Buffer.byteLength(searchTool);
      observed = Math.max(observed, total);
      return { ...exact(total), kind: 'upper_bound' };
    } },
  });
  const turn = await memory.prepareTurn({ ...request, history });
  assert.ok(turn.status === 'ready' && turn.inputPlan && turn.compactionWindow);
  assert.deepEqual(turn.messages, [history[1], request.message]);
  assert.equal(turn.inputPlan.omitted.historyMessages, 1);
  assert.ok(turn.inputPlan.verifiedInputTokens && turn.inputPlan.verifiedInputTokens < 3_000);
  assert.equal(turn.compactionWindow.estimatedConversationTokens, observed);
  assert.equal(turn.compactionWindow.setBy, 'target');
  assert.equal(turn.recordDue, true);
});

test('strict scheduling uses the active route and retains the minimum useful compaction window', async () => {
  const memory = createChatMemory({ ...options, compaction: { atTokens: 1_000 }, maxOutputTokens: 2_000,
    store: { get: async () => null, save: async () => false }, generate: async () => assert.fail(),
  });
  const history = [user('x'.repeat(6_000)), user('y'.repeat(1_400))];
  const turn = await memory.prepareTurn({ ...request, history, instructions: 'A'.repeat(2_100),
    economics: { route: { ...route, contextWindowTokens: 12_000 }, maxInputTokens: 15_000,
      countInput: ({ messages, instructions }) => exact(Buffer.byteLength(JSON.stringify(messages)) + (instructions?.length ?? 0)) },
  });
  assert.ok(turn.status === 'ready' && turn.compactionWindow);
  assert.equal(turn.compactionWindow.raisedFrom, 'target');
  assert.equal(turn.compactionWindow.hardLimitSetBy, 'model_limit');
  assert.equal(turn.compactionWindow.thresholdTokens, 8_000);
  assert.equal(turn.recordDue, true);
});

test('a rejected or stale scheduling recount cannot authorize an otherwise fitted turn', async () => {
  for (const stale of [false, true]) {
    let current = 'a';
    const memory = createChatMemory({ ...options, maxMessages: 0, compaction: true,
      store: { get: async () => null, save: async () => false, getHistoryRevision: async () => current },
      generate: async () => assert.fail(),
      economics: { route, maxInputTokens: 10_000, countInput: ({ messages }) => {
        if (messages.length > 1) {
          if (!stale) throw new Error('unavailable');
          current = 'b';
        }
        return exact(100);
      } },
    });
    const turn = await memory.prepareTurn({ ...request, history: [user('fold')], historyRevision: 'a' });
    assert.equal(turn.status === 'refused' && turn.reason, stale ? 'invalid_turn' : 'input_count_unavailable');
  }
});

test('strict scheduling prices the retained floor on the same scale as the whole conversation', async () => {
  for (const tail of [300, 6_000]) {
    const history = [user('old'), user('new')];
    const memory = createChatMemory({ ...options, compaction: true, maxMessages: 1,
      store: { get: async () => null, save: async () => false }, generate: async () => assert.fail(),
      economics: { route, maxInputTokens: 10_000, countInput: ({ messages }) => exact(messages.length === 3 ? 9_000 : tail + 2_000) },
    });
    const turn = await memory.prepareTurn({ ...request, history });
    assert.ok(turn.status === 'ready' && turn.compactionWindow);
    assert.equal(turn.compactionWindow.estimatedConversationTokens, 9_000);
    assert.equal(turn.compactionWindow.thresholdTokens, tail === 300 ? 8_000 : 10_000);
    assert.equal(turn.recordDue, tail === 300);
  }
});
