// A host can use the /core and /recall subpaths directly.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { planMemoryAssembly, planMemoryBudget, planMemoryPromptCache } from '@alysium/rosemary/core';
import {
  MIN_RESULT_BYTES,
  RECALL_GUIDANCE,
  SEARCH_CONTROL_BYTES,
  SEARCH_TOOL_DEFINITION,
  createSearchTool,
  searchBeforeAnswer,
} from '@alysium/rosemary/recall';

const conversationId = 'chat';
const model = { modelId: 'model/a', ceilingState: /** @type {const} */ ('verified'), calibrationFamily: 'a', priceStep: { state: /** @type {const} */ ('none_published') } };
const binding = { configurationDigest: 'cfg', routeRevision: 'route', authorizationEpoch: 1, entitlementEpoch: 1, lineageEpoch: 1, rolloutGeneration: 1 };

/** Six saved messages and the current one. Each message estimates to 100 tokens; the frame to 50. */
/** @param {{ ceiling?: number; checkpoint?: string; estimatedTokens?: number; qualified?: readonly string[]; searchReserve?: number }} [options] */
function fixture({ ceiling = 10_000, checkpoint = 'ready', estimatedTokens = 120, qualified = ['model/a'], searchReserve } = {}) {
  const rows = Array.from({ length: 7 }, (_, i) => ({ id: 'm' + (i + 1), sequence: i + 1, role: i % 2 ? 'assistant' : 'user', content: 'x' }));
  const current = /** @type {(typeof rows)[number]} */ (rows.at(-1));
  const calls = { readCheckpoint: 0 };
  /** @param {'enabled' | 'disabled'} mode @param {{ checkpointId?: string }} [options] */
  const request = (mode, { checkpointId = conversationId } = {}) => /** @type {any} */ ({
    lifecycle: /** @type {const} */ ('admitted'),
    history: {
      anchor: { conversationId, throughSequence: 7, admittedMessageId: current.id },
      current,
      required: 'instructions',
      budget: {
        tightest: { ceiling, textFactors: { prose: 1, structured: 1, code: 1 } },
        models: [model], conservativeFallbackCeiling: null, outputReserve: 100, toolResultReserve: 0,
        ...(searchReserve !== undefined && { searchReserve }),
      },
      limits: { pageSize: 50, blockSize: 50, attachmentBytes: 0 },
    },
    context: { mode: /** @type {const} */ ('stored'), checkpoint: mode === 'enabled'
      ? { mode, ...(checkpointId && { checkpointId }), estimationModelFamily: 'a', framingAndOvershootReserve: 10 }
      : { mode } },
  });
  /** @param {{ beforeSequence: number | null; limit: number }} input */
  const page = async ({ beforeSequence, limit }) => {
    const older = rows.filter((r) => beforeSequence === null || r.sequence < beforeSequence).reverse().slice(0, limit);
    const last = older.at(-1);
    return { status: 'ready', rows: older, nextBeforeSequence: !last || last.sequence === 1 ? null : last.sequence };
  };
  const ports = {
    readPage: page,
    readRequestLocalPage: page,
    estimator: { version: 'test', estimateInput: (/** @type {{ messages: unknown[] }} */ { messages }) => ({ estimate: 50 + 100 * messages.length, estimatorVersion: 'test' }) },
    materialize: async (/** @type {{ messages: unknown[] }} */ { messages }) => ({ status: 'ready', messages, attachments: [] }),
    async readCheckpoint() {
      calls.readCheckpoint++;
      if (checkpoint !== 'ready') return { status: checkpoint };
      return { status: 'ready', metadata: {
        conversationId, checkpointId: conversationId, revision: 'v1', coveredThrough: 4, binding,
        writerContractId: 'writer', estimatedTokens, estimatorVersion: 'test', modelFamily: 'a',
      } };
    },
    readAuthority: async () => ({ status: 'ready', binding }),
    readLineage: async () => ({ status: 'verified', gapBeforeReach: false }),
    qualifiedAnswerModels: async () => qualified,
  };
  return { request, ports: /** @type {any} */ (ports), calls };
}

/** @param {any} request @param {any} ports @returns {Promise<any>} */
const assemble = (request, ports) => planMemoryAssembly(request, ports);

const all = ['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7'];

describe('planMemoryAssembly uses a saved record as soon as it exists', () => {
  test('a ready record is used at once, while the whole history would still fit', async () => {
    const { request, ports } = fixture();
    const plan = await assemble(request('enabled'), ports);
    assert.equal(plan.status, 'selected');
    assert.equal(plan.mode, 'checkpoint_tail');
    assert.deepEqual(plan.rowIds, ['m5', 'm6', 'm7']);
    assert.deepEqual(plan.checkpoint, { checkpointId: conversationId, revision: 'v1', coveredThrough: 4 });
    assert.equal(plan.checkpointTokens, 130);
    assert.equal(plan.estimatedInputTokens, 50 + 300 + 130);
    assert.equal(plan.tailCoverage, 'complete');
  });

  for (const [name, options, reason] of /** @type {const} */ ([
    ['missing', { checkpoint: 'missing' }, 'checkpoint_missing'],
    ['stale', { checkpoint: 'stale' }, 'checkpoint_stale'],
    ['revoked', { checkpoint: 'revoked' }, 'checkpoint_revoked'],
    ['unavailable', { checkpoint: 'unavailable' }, 'checkpoint_unavailable'],
    ['unqualified for the answer model', { qualified: [] }, 'checkpoint_unqualified'],
    ['too big for the turn', { estimatedTokens: 20_000 }, 'checkpoint_over_budget'],
  ])) {
    test(`a record that is ${name} still sends the whole history that fits, and says why`, async () => {
      const { request, ports } = fixture(options);
      const plan = await assemble(request('enabled'), ports);
      assert.equal(plan.status, 'selected');
      assert.equal(plan.mode, 'whole_history');
      assert.deepEqual(plan.rowIds, all);
      assert.equal(plan.recordUnused, reason);
      assert.equal('reason' in plan, false);
    });
  }

  test('a chat with no checkpoint yet sends the whole history with nothing to report, and never reads the store', async () => {
    const { request, ports, calls } = fixture();
    const plan = await assemble(request('enabled', { checkpointId: '' }), ports);
    assert.equal(plan.mode, 'whole_history');
    assert.deepEqual(plan.rowIds, all);
    assert.equal('recordUnused' in plan, false);
    assert.equal(calls.readCheckpoint, 0);
  });

  test('nothing changes when checkpoints are disabled: the store is never read', async () => {
    const { request, ports, calls } = fixture();
    const plan = await assemble(request('disabled'), ports);
    assert.equal(plan.mode, 'whole_history');
    assert.deepEqual(plan.rowIds, all);
    assert.equal('recordUnused' in plan, false);
    assert.equal(calls.readCheckpoint, 0);
  });

  test('nothing changes once history no longer fits: the record is used, or the bounded fallback names why not', async () => {
    const ceiling = 100 + 50 + 400 + 130;
    const used = fixture({ ceiling });
    assert.equal((await assemble(used.request('enabled'), used.ports)).mode, 'checkpoint_tail');
    const lost = fixture({ ceiling, checkpoint: 'missing' });
    const plan = await assemble(lost.request('enabled'), lost.ports);
    assert.equal(plan.mode, 'bounded_fallback');
    assert.equal(plan.reason, 'checkpoint_missing');
  });
});

describe('the turn budget keeps room for search', () => {
  const budget = { tightest: { ceiling: 1_000, textFactors: { prose: 1, structured: 1, code: 1 } }, models: [model],
    conservativeFallbackCeiling: null, requiredInput: 'x', outputReserve: 100, toolResultReserve: 50 };
  const estimator = { version: 'test', estimateInput: () => ({ estimate: 10, estimatorVersion: 'test' }) };

  test('searchReserve comes off the input limit like the other reserves, and leaving it out changes nothing', () => {
    const without = planMemoryBudget(budget, estimator);
    const withRoom = planMemoryBudget({ ...budget, searchReserve: 200 }, estimator);
    assert.equal(without.status, 'ready');
    assert.equal(withRoom.status, 'ready');
    assert.equal(without.maxInputTokens, 850);
    assert.equal(withRoom.maxInputTokens, 650);
    assert.deepEqual(withRoom.basis, without.basis);
  });

  test('an invalid searchReserve makes the budget unavailable', () => {
    for (const searchReserve of [-1, 1.5, Number.NaN]) {
      assert.equal(planMemoryBudget({ ...budget, searchReserve }, estimator).status, 'refused');
    }
  });

  test('planMemoryAssembly takes it through the history budget: the room it keeps is not spent on history', async () => {
    // The output reserve, the frame and all seven messages fit exactly.
    const ceiling = 100 + 50 + 700;
    const plain = fixture({ ceiling, checkpoint: 'missing' });
    const fits = await assemble(plain.request('enabled'), plain.ports);
    assert.equal(fits.mode, 'whole_history');
    assert.equal(fits.maxInputTokens, 750);
    const reserved = fixture({ ceiling, checkpoint: 'missing', searchReserve: 300 });
    const plan = await assemble(reserved.request('enabled'), reserved.ports);
    assert.equal(plan.mode, 'bounded_fallback');
    assert.equal(plan.maxInputTokens, 450);
    assert.ok(plan.estimatedInputTokens <= 450);
    assert.equal(plan.rowIds.at(-1), 'm7');
    assert.ok(plan.rowIds.length < 7);
  });
});

describe('the search pieces come from /recall', () => {
  test('the tool definition, byte constants and guidance are the values the front door uses', () => {
    const definition = JSON.parse(SEARCH_TOOL_DEFINITION);
    assert.equal(definition.name, 'search_conversation');
    assert.ok(definition.description.includes(RECALL_GUIDANCE));
    assert.deepEqual(definition.inputSchema.required, ['query']);
    assert.ok(Number.isSafeInteger(MIN_RESULT_BYTES) && MIN_RESULT_BYTES > 0);
    assert.ok(Number.isSafeInteger(SEARCH_CONTROL_BYTES) && SEARCH_CONTROL_BYTES > 0);
  });

  const text = 'The electrician is Dana Okafor.';
  const candidate = { conversationId, messageId: 'm2', revision: 'r1', sequence: 2, speaker: /** @type {const} */ ('visitor'),
    startByte: 0, endByte: new TextEncoder().encode(text).length };
  const searchIndex = {
    searchCandidates: async () => [candidate],
    readSource: async () => ({ ...candidate, text }),
  };

  test('searchBeforeAnswer finds a passage for a question and fits it in the room', async () => {
    const found = await searchBeforeAnswer({ conversationId, searchIndex: /** @type {any} */ (searchIndex),
      message: { content: 'Who is the electrician?' }, shown: [], roomBytes: 4_096 });
    assert.ok(found);
    assert.equal(found.message.role, 'user');
    assert.ok(found.message.content.includes('Dana Okafor'));
    assert.equal(found.bytes, new TextEncoder().encode(found.message.content).length);
    assert.equal(await searchBeforeAnswer({ conversationId, searchIndex: /** @type {any} */ (searchIndex),
      message: { content: 'Great, thanks!' }, shown: [], roomBytes: 4_096 }), null);
  });

  test('createSearchTool searches within the room left after the search before the answer', async () => {
    const tool = createSearchTool({ conversationId, searchIndex: /** @type {any} */ (searchIndex), resultBytes: 4_096, beforeAnswerBytes: 4_096 - MIN_RESULT_BYTES + 1 });
    const reply = await tool.execute({ query: 'electrician' });
    assert.equal(reply.status, 'room_used');
    assert.equal(tool.usage.exhausted, true);
    const roomy = createSearchTool({ conversationId, searchIndex: /** @type {any} */ (searchIndex), resultBytes: 4_096, beforeAnswerBytes: 0 });
    assert.equal((await roomy.execute({ query: 'electrician' })).status, 'verified');
  });
});

/** @param {any} request @returns {any} */
const cachePlan = (request) => planMemoryPromptCache(request);

describe('planMemoryPromptCache with a qualified record', () => {
  const parts = /** @type {const} */ ([
    { stability: 'stable', identity: 'tools@1' },
    { stability: 'stable', identity: 'system@1' },
    { stability: 'stable', identity: 'record:v1' },
    { stability: 'turn_local' },
  ]);
  const request = { historyEnabled: true, carriesCheckpoint: true, providerCaching: /** @type {const} */ ('explicit'),
    qualification: /** @type {const} */ ('qualified'), route: /** @type {const} */ ('primary'), parts };

  test('left out, a turn that carries a record stays off, as before', () => {
    assert.deepEqual(cachePlan(request), { status: 'ineligible', reason: 'checkpoint_carried', affinity: 'off', providerCaching: 'explicit' });
  });

  test('qualified, the record part joins the stable prefix', () => {
    assert.deepEqual(cachePlan({ ...request, checkpointQualification: 'qualified', previousStablePrefix: ['tools@1', 'system@1', 'record:v1'] }), {
      status: 'eligible', affinity: 'scoped', providerCaching: 'explicit', prefixLength: 3, matchingPreviousParts: 3,
    });
    // A new record has a new identity, so only the parts before it still match.
    assert.equal(cachePlan({ ...request, checkpointQualification: 'qualified',
      parts: [parts[0], parts[1], { stability: 'stable', identity: 'record:v2' }, parts[3]],
      previousStablePrefix: ['tools@1', 'system@1', 'record:v1'] }).matchingPreviousParts, 2);
  });

  test('qualified, every other rule still applies', () => {
    const q = { ...request, checkpointQualification: /** @type {const} */ ('qualified') };
    assert.equal(cachePlan({ ...q, historyEnabled: false }).reason, 'history_off');
    assert.equal(cachePlan({ ...q, providerCaching: 'unknown' }).reason, 'unknown_caching_type');
    assert.equal(cachePlan({ ...q, route: 'fallback' }).reason, 'fallback_route');
    assert.equal(cachePlan({ ...q, qualification: 'provider_boundary_unverified' }).reason, 'provider_boundary_unverified');
  });
});
