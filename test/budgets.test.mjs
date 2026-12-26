import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createChatMemory, createModelFacts } from '@alysium/rosemary';

const model = 'anthropic/claude-haiku-5.5';
const models = createModelFacts({ refreshMs: false });
const conversationId = 'print';
/** @param {string} content */
const user = (content) => ({ role: /** @type {const} */ ('user'), content });
/** @param {unknown[]} entries */
const reply = (entries) => ({ finishReason: 'stop', text: JSON.stringify({ schemaVersion: 'continuity-record-v1', entries }) });

/** @param {string} quote */
async function withRecord(quote) {
  const history = [user(quote)];
  /** @type {Map<string, import('@alysium/rosemary').MemorySavedRecord>} */
  const records = new Map();
  /** @type {import('@alysium/rosemary').MemoryRecordStore} */
  const store = {
    get: async id => records.get(id) ?? null,
    save: async record => (records.get(record.conversationId)?.coveredThrough ?? 0) === record.expectedCoveredThrough
      && Boolean(records.set(record.conversationId, record)),
  };
  const setup = { model, models, store, search: /** @type {const} */ (false), maxMessages: 0 };
  const seed = createChatMemory({ ...setup, generate: async () => reply([{ category: 'standing_instruction',
    citation: { sourceId: '1', speaker: 'visitor', quote, startByte: 0, endByte: Buffer.byteLength(quote) } }]) });
  assert.equal((await seed.compact({ conversationId, history })).status, 'saved');
  const prior = await store.get(conversationId);
  assert.ok(prior && prior.coveredThrough === 1);
  return { setup, history, store, prior };
}

test('interrupted large writes resume from the last complete source and retain current rules and changes', async () => {
  const original = 'Always print on blue paper.';
  const { setup, history, store, prior } = await withRecord(original);
  const rule = 'Always ask before printing.';
  const old = 'Route to Pine.';
  const updated = 'Route to Cedar.';
  const withdrawn = 'Withdraw the blue paper rule.';
  const padding = '界🪴"\\\n'.repeat(4_000);
  history.push(user(padding + rule + old), user(padding + updated + withdrawn));
  /** @param {number} sequence @param {string} quote */
  const cite = (sequence, quote) => {
    const text = history[sequence - 1].content;
    const startByte = Buffer.byteLength(text.slice(0, text.indexOf(quote)));
    return { sourceId: String(sequence), speaker: 'visitor', quote, startByte, endByte: startByte + Buffer.byteLength(quote) };
  };
  /** @param {number} sequence @param {string} text */
  const claim = (sequence, text) => ({ text, citations: [cite(sequence, text)] });
  const first = reply([{ category: 'standing_instruction', citation: cite(2, rule) }, { category: 'goal', claim: claim(2, old) }]);
  const changes = [
    { category: 'correction', prior: claim(2, old), latest: claim(3, updated) },
    { category: 'withdrawal', prior: claim(1, original), latest: claim(3, withdrawn) },
  ];
  const responses = [null, { finishReason: 'stop', text: '{' }, first, null, reply(changes), reply(changes)];
  let busy = true, allowed = false, reports = 0;
  /** @type {number[][]} */
  const seen = [];
  /** @type {import('@alysium/rosemary').MemorySummaryCall[]} */
  const approvals = [];
  const reload = () => createChatMemory({
    ...setup, compaction: { verbatimUserTokens: 0 },
    lock: { reserve: async () => busy ? null : 'lease', release: async () => {} },
    summaryCalls: { approve(call) { approvals.push(call); return allowed; }, report() { reports++; } },
    async generate({ prompt, instructions, maxRetries }) {
      const { units } = JSON.parse(prompt);
      seen.push(units.map((/** @type {any} */ u) => u.source.sequence));
      for (const { source } of units) assert.equal(source.text, history[source.sequence - 1].content);
      const bound = approvals.at(-1)?.maxInputTokens ?? 0;
      assert.ok(bound >= Buffer.byteLength(prompt) + Buffer.byteLength(instructions) && bound <= 64_008);
      assert.equal(maxRetries, 0);
      const response = responses.shift();
      if (!response) throw new Error('interrupted');
      return response;
    },
  });
  let memory = reload();
  const compact = () => memory.compact({ conversationId, history });
  assert.deepEqual(await compact(), { status: 'busy' });
  busy = false;
  const denied = await compact();
  assert.ok(denied.status === 'failed' && denied.reason === 'admission_refused' && denied.usage.calls === 0);
  allowed = true;
  memory = reload();
  const interrupted = await compact();
  assert.ok(interrupted.status === 'failed' && interrupted.reason === 'provider_error' && interrupted.usage.calls === 1);
  assert.deepEqual(await compact(), { status: 'skipped', reason: 'backing_off' });
  assert.equal(await store.get(conversationId), prior);
  memory = reload();
  const partial = await compact();
  assert.ok(partial.status === 'saved' && partial.coveredThrough === 2 && partial.usage.calls === 3 && !partial.dropped);
  assert.equal((await store.get(conversationId))?.coveredThrough, 2);
  memory = reload();
  const complete = await compact();
  assert.ok(complete.status === 'saved' && complete.coveredThrough === 3 && !complete.dropped, JSON.stringify(complete));
  history.push(user('Continue.'));
  const ordinary = await compact();
  assert.ok(ordinary.status === 'saved' && ordinary.coveredThrough === 4 && !ordinary.dropped);
  assert.deepEqual(seen, [[2], [2], [2], [3], [3], [4]]);
  assert.deepEqual([new Set(approvals.map(call => call.callId)).size, reports], [7, 6]);
  const next = await reload().prepareTurn({ conversationId, history, message: user('Where next?') });
  assert.ok(next.status === 'ready');
  const { entries } = JSON.parse(String(next.messages[0].content).split('\n\n').at(-1) ?? '');
  assert.deepEqual(entries.map((/** @type {any} */ e) => [e.category, e.latest?.text ?? e.citation?.quote]),
    [['correction', updated], ['withdrawal', withdrawn], ['standing_instruction', rule]]);
  for (const entry of entries) {
    for (const c of entry.citation ? [entry.citation] : [...entry.prior.citations, ...entry.latest.citations]) {
      assert.equal(c.sourceId, String(c.sequence));
      assert.deepEqual(Buffer.from(history[c.sequence - 1].content).subarray(c.startByte, c.endByte), Buffer.from(c.quote));
    }
  }
});

test('paid empty-record skips keep the prior record and space attempts across due turns', async () => {
  const { setup, history, store, prior } = await withRecord('Always print on blue paper.');
  let calls = 0, approvals = 0, reports = 0;
  const memory = createChatMemory({
    ...setup, compaction: { atTokens: 1_000, recordCharacters: 80 },
    generate: async () => { calls++; return reply([]); },
    summaryCalls: { approve: () => { approvals++; return true; }, report: () => { reports++; } },
  });
  history.push(user('Print this draft. '.repeat(150)));
  const message = user('Continue.');
  const attempts = [];
  for (let turn = 0; turn < 33; turn++) {
    const prepared = await memory.prepareTurn({ conversationId, history, message });
    assert.ok(prepared.status === 'ready' && prepared.recordDue);
    history.push(message);
    const result = await memory.compact({ conversationId, history });
    assert.ok(result.status === 'skipped');
    if (result.reason === 'record_would_be_empty') {
      attempts.push(turn);
      assert.deepEqual(result.usage, { calls: 2, inputTokens: null, outputTokens: null });
    } else assert.equal(result.reason, 'backing_off');
    assert.equal(await store.get(conversationId), prior);
    if (turn === 2) assert.deepEqual([calls, approvals, reports], [4, 4, 4]);
  }
  assert.deepEqual(attempts, [0, 1, 3, 7, 15, 31]);
  assert.deepEqual([calls, approvals, reports], [12, 12, 12]);
  assert.deepEqual(await memory.compact({ conversationId, history }), { status: 'skipped', reason: 'backing_off' });
});

test('a busy retry stays eligible, each dispatch needs admission, and progress resets spacing even at the three-call limit', async () => {
  const { setup, history } = await withRecord('Use blue paper for each of these copies. '.repeat(15));
  history.push(user('Print.'), user('x'.repeat(35_000)));
  const small = reply([{ category: 'standing_instruction',
    citation: { sourceId: '2', speaker: 'visitor', quote: 'Print.', startByte: 0, endByte: 6 } }]);
  const malformed = { finishReason: 'stop', text: '{' };
  const responses = [reply([]), reply([]), malformed, small, malformed];
  let busy = false, leases = 0, approvals = 0, reports = 0;
  const memory = createChatMemory({
    ...setup, compaction: { recordCharacters: 240 },
    lock: { reserve: async () => busy ? null : String(++leases), release: async () => {} },
    summaryCalls: { approve: () => ++approvals <= 5, report: () => { reports++; } },
    generate: async () => responses.shift() ?? assert.fail('dispatch without approval'),
  });
  const compact = () => memory.compact({ conversationId, history });
  const first = await compact();
  assert.ok(first.status === 'skipped' && first.reason === 'record_would_be_empty');
  history.push(user('y'.repeat(35_000)));
  busy = true;
  assert.deepEqual(await compact(), { status: 'busy' });
  assert.deepEqual([leases, approvals, reports], [1, 2, 2]);
  busy = false;
  const progress = await compact();
  assert.ok(progress.status === 'saved' && progress.coveredThrough === 3 && progress.usage.calls === 3);
  assert.deepEqual([leases, approvals, reports], [2, 5, 5]);
  // The next two due jobs both get as far as admission. No call or report after a refusal.
  for (let i = 0; i < 2; i++) {
    history.push(user('Continue.'));
    assert.deepEqual(await compact(), { status: 'failed', reason: 'admission_refused', usage: { calls: 0, inputTokens: 0, outputTokens: 0 } });
  }
  assert.deepEqual([leases, approvals, reports], [4, 7, 5]);
});

test('summary approval covers every rendered UTF-8 byte while the ordinary fold and output limits stay put', async () => {
  for (const content of ['x'.repeat(42_000), '"\\\n\u0000'.repeat(3_500), '漢字💡é'.repeat(3_500)]) {
    /** @type {import('@alysium/rosemary').MemorySummaryCall[]} */
    const holds = [];
    /** @type {import('@alysium/rosemary').MemorySummaryCallReport[]} */
    const used = [];
    let bytes = 0;
    const memory = createChatMemory({
      model, models, search: false, maxMessages: 0,
      store: { get: async () => null, save: async () => true },
      summaryCalls: {
        approve: call => { holds.push(call); return true; },
        report: (_call, usage) => { used.push(usage); },
      },
      generate: async ({ instructions, prompt }) => {
        bytes = Buffer.byteLength(instructions) + Buffer.byteLength(prompt);
        return { ...reply([]), usage: { outputTokens: 0 } };
      },
    });
    const result = await memory.compact({ conversationId, history: [user(content)] });
    assert.deepEqual(result, { status: 'saved', coveredThrough: 1, usage: { calls: 1, inputTokens: null, outputTokens: 0 } });
    assert.equal(holds.length, 1);
    assert.equal(holds[0].maxOutputTokens, 30_016);
    assert.ok(holds[0].maxInputTokens >= bytes && holds[0].maxInputTokens <= 64_008, `${holds[0].maxInputTokens} for ${bytes} bytes`);
    assert.deepEqual(used, [{ inputTokens: null, outputTokens: 0, modelId: null, providerId: null, generationId: null }]);
  }
});

test('tiny search room reserves controls separately and accounts for every parallel or repeated reply', async () => {
  let searches = 0;
  const memory = createChatMemory({
    model, models, search: { resultBytes: 144 },
    searchIndex: { searchCandidates: async () => { searches++; return []; }, readSource: async () => null },
    store: { get: async () => null, save: async () => true }, generate: async () => assert.fail('unexpected write'),
  });
  const turn = await memory.prepareTurn({ conversationId, history: [], message: user('Check the draft.') });
  assert.ok(turn.status === 'ready' && turn.tools.search_conversation && turn.compactionWindow);
  const tool = turn.tools.search_conversation;
  const ask = () => tool.execute({ query: 'draft' });
  const replies = await Promise.all(Array.from({ length: 5 }, ask));
  assert.equal(searches, 1);
  assert.deepEqual(replies.map(r => r.status), ['unavailable', 'room_used', 'room_used', 'room_used', 'room_used']);
  assert.deepEqual(replies.map(r => Buffer.byteLength(JSON.stringify(r))), [141, 109, 109, 109, 109]);
  assert.deepEqual(tool.usage, { resultBytes: 141, controlBytes: 436, reservedControlBytes: 436, exhausted: true });
  // 527 estimated tokens for the definition, 294 for the 144 + 436 bytes.
  assert.equal(turn.maxInputTokens - turn.compactionWindow.hardLimitTokens, 821);
  // A host can still call the tool after exhaustion. The excess stays visible.
  assert.equal((await ask()).status, 'room_used');
  assert.equal(tool.usage.controlBytes, 545);
  assert.equal(searches, 1);
});

test('a host can stop a repeating search after exhaustion or two tool steps, whichever comes first', async () => {
  for (const resultBytes of [144, 8_192]) {
    let searches = 0;
    const memory = createChatMemory({
      model, models, compaction: false, search: { resultBytes },
      searchIndex: { searchCandidates: async () => { searches++; return []; }, readSource: async () => null },
    });
    const turn = await memory.prepareTurn({ conversationId, history: [], message: user('Check the draft.') });
    assert.ok(turn.status === 'ready' && turn.tools.search_conversation);
    const tool = turn.tools.search_conversation;
    // The scripted host allows two parallel calls per step, then disables tools for the answer.
    let steps = 0;
    while (steps < 2 && !tool.usage.exhausted) {
      await Promise.all(['draft', 'copy'].map(query => tool.execute({ query })));
      steps++;
    }
    const { exhausted, controlBytes, reservedControlBytes } = tool.usage;
    assert.deepEqual([steps, searches, exhausted, controlBytes], resultBytes === 144 ? [1, 1, true, 109] : [2, 4, false, 0]);
    assert.ok(controlBytes <= reservedControlBytes && tool.usage.resultBytes <= resultBytes);
  }
});

test('a paid no-progress delay belongs to one history revision, even if the next revision has the same length', async () => {
  const quote = 'Keep the submitted draft exactly as printed.';
  const history = [user(quote)];
  let revision = 'original';
  let calls = 0;
  /** @type {import('@alysium/rosemary').MemorySavedRecord | null} */
  let saved = null;
  /** @type {import('@alysium/rosemary').MemoryRecordStore} */
  const store = {
    getHistoryRevision: async () => revision,
    get: async () => saved,
    save: async request => {
      if (request.expectedHistoryRevision !== revision || request.expectedCoveredThrough !== (saved?.coveredThrough ?? 0)) return false;
      saved = request;
      return true;
    },
  };
  const setup = { model, models, store, search: /** @type {const} */ (false), maxMessages: 0 };
  const seed = createChatMemory({ ...setup, generate: async () => reply([{ category: 'standing_instruction',
    citation: { sourceId: '1', speaker: 'visitor', quote, startByte: 0, endByte: Buffer.byteLength(quote) } }]) });
  assert.equal((await seed.compact({ conversationId, history, historyRevision: revision })).status, 'saved');
  const memory = createChatMemory({
    ...setup, compaction: { atTokens: 1_000, recordCharacters: 80 },
    generate: async () => { calls++; return reply([]); },
  });
  history.push(user('Read my draft. '.repeat(200)));
  for (const expected of ['record_would_be_empty', 'record_would_be_empty', 'backing_off']) {
    history.push(user('Continue.'));
    const result = await memory.compact({ conversationId, history, historyRevision: revision });
    assert.ok(result.status === 'skipped' && result.reason === expected);
  }
  assert.equal(calls, 4);
  revision = 'edited';
  saved = null;
  history[0] = user('Review the replacement.');
  const recovered = await memory.compact({ conversationId, history, historyRevision: revision });
  assert.equal(recovered.status, 'saved');
  assert.ok(calls > 4);
});
