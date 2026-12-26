import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { planMemoryAssembly } from '@alysium/rosemary/core';

/** @typedef {import('@alysium/rosemary/core').MemoryAssemblyRequest<number, string>} AssemblyRequest */
/** @typedef {import('@alysium/rosemary/core').MemoryAssemblyCheckpointMetadata} Checkpoint */
/** @typedef {import('@alysium/rosemary/core').MemoryAssemblyPorts<number, string, string, string>} AssemblyPorts */
/** @typedef {import('@alysium/rosemary/core').MemoryHistoryPageRequest} PageRequest */
/** @typedef {import('@alysium/rosemary/core').MemoryHistoryMessage<string>} Row */
/** @typedef {import('@alysium/rosemary/core').MemoryAssemblyPlan} AssemblyPlan */

const binding = {
  configurationDigest: 'configuration-1',
  routeRevision: 'route-1',
  authorizationEpoch: 3,
  entitlementEpoch: 5,
  lineageEpoch: 9,
  rolloutGeneration: 2,
};

/** @param {number} [end] */
function fixture(end = 120) {
  /** @type {Row & { role: 'user' }} */
  const current = {
    id: `row-${end}`,
    sequence: end,
    role: 'user',
    content: 'exact-current-content',
  };
  /** @type {Row[]} */
  const rows = Array.from({ length: end }, (_, index) => ({
    id: `row-${index + 1}`,
    sequence: index + 1,
    role: /** @type {Row['role']} */ (index % 2 === 0 || index + 1 === end ? 'user' : 'assistant'),
    content: `private-body-${index + 1}`,
  })).reverse();

  /** @type {AssemblyRequest} */
  const request = {
    lifecycle: 'admitted',
    context: {
      mode: 'stored',
      checkpoint: {
        mode: 'enabled',
        checkpointId: 'checkpoint-1',
        estimationModelFamily: 'fixture-family',
        framingAndOvershootReserve: 3,
        mismatchReserve: 20,
      },
    },
    history: {
      anchor: {
        conversationId: 'conversation-1',
        throughSequence: end,
        admittedMessageId: current.id,
      },
      current,
      required: 5,
      budget: {
        tightest: { ceiling: 124, textFactors: { prose: 1, structured: 1, code: 1 } },
        models: [
          {
            modelId: 'fixture-answer',
            ceilingState: 'verified',
            calibrationFamily: 'fixture-family',
            priceStep: { state: 'none_published' },
          },
        ],
        conservativeFallbackCeiling: null,
        outputReserve: 10,
        toolResultReserve: 8,
      },
      limits: { pageSize: 7, routeReachRows: 20, blockSize: 4, attachmentBytes: 10 },
    },
  };
  /** @type {Checkpoint} */
  const metadata = {
    checkpointId: 'checkpoint-1',
    revision: 'record-revision-1',
    coveredThrough: 110,
    conversationId: 'conversation-1',
    binding,
    writerContractId: 'writer-contract-1',
    estimatedTokens: 10,
    estimatorVersion: 'fixture-estimator-1',
    modelFamily: 'fixture-family',
  };

  /** @type {string[]} */
  const calls = [];
  /** @type {readonly Row[]} */
  let selectedRows = [];
  /** @param {PageRequest} page @param {readonly Row[]} source */
  function inputPage(page, source) {
    const available = source.filter(
      (row) =>
        row.sequence <= page.anchor.throughSequence &&
        (page.beforeSequence === null || row.sequence < page.beforeSequence)
    );
    const pageRows = available.slice(0, page.limit);
    return {
      status: /** @type {const} */ ('ready'),
      rows: pageRows,
      nextBeforeSequence:
        available.length > page.limit ? (pageRows.at(-1)?.sequence ?? null) : null,
    };
  }

  /** @type {AssemblyPorts} */
  const ports = {
    readPage: async (page) => {
      calls.push('stored-page');
      assert.equal(page.anchor.conversationId, 'conversation-1');
      return inputPage(page, rows);
    },
    readRequestLocalPage: async (page) => {
      calls.push('request-local-page');
      return inputPage(page, rows.slice(1, 3));
    },
    estimator: {
      version: 'fixture-estimator-1',
      estimateInput({ required, messages }) {
        return {
          estimate: required + messages.length * 4,
          estimatorVersion: 'fixture-estimator-1',
        };
      },
    },
    readCheckpoint: async (input) => {
      calls.push('checkpoint-metadata');
      assert.equal(input.currentMessageId, current.id);
      return { status: 'ready', metadata };
    },
    readAuthority: async () => {
      calls.push('authority');
      return { status: 'ready', binding };
    },
    readLineage: async (input) => {
      calls.push('lineage');
      assert.equal(input.historyAnchor.admittedMessageId, current.id);
      return { status: 'verified', gapBeforeReach: false };
    },
    qualifiedAnswerModels: async (input) => {
      calls.push('qualified-models');
      assert.equal(input.writerContractId, 'writer-contract-1');
      return ['fixture-answer', 'unreachable-model'];
    },
    materialize: async ({ messages }) => {
      calls.push('materialize');
      selectedRows = messages;
      return {
        status: 'ready',
        messages: messages.map(({ content }) => content),
        attachments: messages.flatMap((row, index) =>
          [90, 100, 101, 109, 111, end].includes(row.sequence)
            ? [
                {
                  id: `attachment-${row.sequence}`,
                  messageId: row.id,
                  messageIndex: index,
                  sizeBytes: 2,
                  reference: 'private-attachment-reference',
                },
              ]
            : []
        ),
      };
    },
  };
  return { request, ports, rows, metadata, calls, selectedRows: () => selectedRows };
}

/** @param {AssemblyPlan} result @param {string} mode */
function assertMode(result, mode) {
  assert.equal(result.status, 'selected');
  assert.equal(result.mode, mode);
  return result;
}

describe('public portable checkpoint assembly', () => {
  test('should keep whole history and the exact current turn once when history fits', async () => {
    const { request, ports, calls, selectedRows } = fixture(6);
    const result = assertMode(await planMemoryAssembly(request, ports), 'whole_history');
    assert.deepEqual(result.rowIds, ['row-1', 'row-2', 'row-3', 'row-4', 'row-5', 'row-6']);
    assert.equal(selectedRows().at(-1)?.content, request.history.current.content);
    assert.deepEqual(result.attachments, [
      { id: 'attachment-6', messageId: 'row-6', messageIndex: 5, sizeBytes: 2 },
    ]);
    assert.equal(result.omitted, 0);
    // A ready record is tried first; this one covers more than the chat has, so the whole history goes, with why.
    assert.deepEqual(calls, ['stored-page', 'checkpoint-metadata', 'materialize']);
    assert.equal(result.mode === 'whole_history' && result.recordUnused, 'checkpoint_stale');
    assert.doesNotMatch(JSON.stringify(result), /private-|exact-current-content/);
  });

  test('should carry the record reference with every newer raw row and only selected attachments', async () => {
    const { request, ports, calls, selectedRows } = fixture();
    const result = assertMode(await planMemoryAssembly(request, ports), 'checkpoint_tail');
    assert.equal(result.mode, 'checkpoint_tail');
    assert.deepEqual(result.checkpoint, {
      checkpointId: 'checkpoint-1',
      revision: 'record-revision-1',
      coveredThrough: 110,
    });
    assert.deepEqual(result.answerModelIds, ['fixture-answer']);
    assert.equal(result.tailCoverage, 'complete');
    assert.equal(result.omitted, 0);
    assert.equal(result.estimatedInputTokens, 58);
    assert.equal(result.maxInputTokens, 106);
    assert.deepEqual(
      result.rowIds,
      Array.from({ length: 10 }, (_, index) => `row-${index + 111}`)
    );
    assert.deepEqual(result.attachments, [
      { id: 'attachment-111', messageId: 'row-111', messageIndex: 0, sizeBytes: 2 },
      { id: 'attachment-120', messageId: 'row-120', messageIndex: 9, sizeBytes: 2 },
    ]);
    assert.deepEqual(
      selectedRows().map(({ id }) => id),
      result.rowIds
    );
    assert.equal(calls.filter((value) => value === 'materialize').length, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
    assert.doesNotMatch(JSON.stringify(result), /private-|exact-current-content|configuration-1/);
  });

  test('should report the verified gap outside the 20-row reach without widening it', async () => {
    const { request, ports, metadata, rows } = fixture();
    const tested = {
      ...ports,
      readCheckpoint: async () =>
        /** @type {const} */ ({
          status: 'ready',
          metadata: { ...metadata, coveredThrough: 90 },
        }),
      readLineage: async () => /** @type {const} */ ({ status: 'verified', gapBeforeReach: true }),
    };
    const result = assertMode(await planMemoryAssembly(request, tested), 'checkpoint_tail');
    assert.equal(result.mode, 'checkpoint_tail');
    assert.equal(result.tailCoverage, 'gap');
    assert.equal(result.omitted, null);
    assert.deepEqual(
      result.rowIds,
      Array.from({ length: 20 }, (_, index) => `row-${index + 101}`)
    );
    assert.deepEqual(
      result.attachments.map(({ id }) => id),
      ['attachment-101', 'attachment-109', 'attachment-111', 'attachment-120']
    );
    const firstUncovered = rows.findIndex(({ sequence }) => sequence === 100);
    rows.splice(firstUncovered, 10);
    const noGap = assertMode(
      await planMemoryAssembly(request, {
        ...tested,
        readLineage: ports.readLineage,
      }),
      'checkpoint_tail'
    );
    assert.equal(noGap.mode, 'checkpoint_tail');
    assert.equal(noGap.tailCoverage, 'complete');

    rows[19] = { ...rows[19], role: 'assistant' };
    const legalTail = assertMode(
      await planMemoryAssembly(request, { ...tested, readLineage: ports.readLineage }),
      'checkpoint_tail'
    );
    assert.equal(legalTail.mode, 'checkpoint_tail');
    assert.equal(legalTail.tailCoverage, 'gap');
    assert.equal(legalTail.omitted, null);
    assert.equal(legalTail.rowIds[0], 'row-103');
  });

  test('should keep a legal newest raw tail when the record and whole tail exceed the cap', async () => {
    const { request, ports, metadata, selectedRows } = fixture();
    const result = assertMode(
      await planMemoryAssembly(request, {
        ...ports,
        readCheckpoint: async () => ({
          status: 'ready',
          metadata: { ...metadata, coveredThrough: 90, estimatedTokens: 55 },
        }),
      }),
      'checkpoint_tail'
    );
    assert.equal(result.mode, 'checkpoint_tail');
    assert.equal(result.tailCoverage, 'gap');
    assert.equal(result.historyState, 'budget_limited');
    assert.ok(result.estimatedInputTokens <= result.maxInputTokens);
    assert.ok(result.rowIds.length > 1 && result.rowIds.length < 20);
    assert.equal(selectedRows()[0].role, 'user');
    assert.equal(result.rowIds.at(-1), 'row-120');
  });

  test('should fall back to a legal raw window when the record is stale, revoked, missing or over budget', async () => {
    const { request, ports, metadata, rows, selectedRows } = fixture();
    rows[19] = { ...rows[19], role: 'assistant' };
    rows[16] = { ...rows[16], role: 'system' };
    for (const [change, reason] of /** @type {readonly [Partial<AssemblyPorts>, string][]} */ ([
      [{ readCheckpoint: async () => ({ status: 'missing' }) }, 'checkpoint_missing'],
      [{ readCheckpoint: async () => ({ status: 'stale' }) }, 'checkpoint_stale'],
      [{ readCheckpoint: async () => ({ status: 'revoked' }) }, 'checkpoint_revoked'],
      [{ readCheckpoint: async () => ({ status: 'unavailable' }) }, 'checkpoint_unavailable'],
      [
        {
          readCheckpoint: async () => ({
            status: 'ready',
            metadata: { ...metadata, conversationId: 'other-tenant-private' },
          }),
        },
        'checkpoint_revoked',
      ],
      [
        {
          readAuthority: async () => ({
            status: 'ready',
            binding: { ...binding, rolloutGeneration: binding.rolloutGeneration + 1 },
          }),
        },
        'checkpoint_stale',
      ],
      [
        {
          readCheckpoint: async () => ({
            status: 'ready',
            metadata: { ...metadata, estimatedTokens: 200 },
          }),
        },
        'checkpoint_over_budget',
      ],
    ])) {
      const result = assertMode(
        await planMemoryAssembly(request, { ...ports, ...change }),
        'bounded_fallback'
      );
      assert.equal(result.mode, 'bounded_fallback');
      assert.equal(result.reason, reason);
      assert.ok(result.estimatedInputTokens <= result.maxInputTokens);
      assert.equal(selectedRows()[0].role, 'user');
      assert.ok(!selectedRows().some(({ role }) => role === 'system'));
      assert.doesNotMatch(
        JSON.stringify(result),
        /other-tenant|checkpoint-1|private-|exact-current-content/
      );
    }
  });

  test('should honor unverified and superseded lineage from the host while replaying raw rows as stored', async () => {
    const { request, ports } = fixture();
    for (const recorded of /** @type {const} */ (['unverified', 'superseded'])) {
      const result = assertMode(
        await planMemoryAssembly(
          { ...request, lifecycle: 'retry' },
          { ...ports, readLineage: async () => ({ status: recorded }) }
        ),
        'bounded_fallback'
      );
      assert.equal(result.mode, 'bounded_fallback');
      assert.equal(result.reason, `checkpoint_lineage_${recorded}`);
      assert.equal(result.rowIds.at(-1), request.history.current.id);
      assert.ok(result.rowIds.includes('row-102'));
      assert.equal(result.rowIds.filter((id) => id === 'row-120').length, 1);
    }
  });

  test('should reject a stale current receipt and skip stopped or reconnect work', async () => {
    const { request, ports, calls } = fixture();
    for (const lifecycle of /** @type {const} */ (['stopped', 'reconnect'])) {
      assert.deepEqual(await planMemoryAssembly({ ...request, lifecycle }, ports), {
        status: 'skipped',
        reason: lifecycle,
      });
    }
    assert.deepEqual(calls, []);
    const wrongReceipt = {
      ...request,
      history: {
        ...request.history,
        anchor: { ...request.history.anchor, admittedMessageId: 'previous-receipt' },
      },
    };
    assert.equal((await planMemoryAssembly(wrongReceipt, ports)).status, 'unavailable');
    assert.deepEqual(calls, []);
  });

  test('should fail closed when an authorized page is lost before checkpoint-tail planning', async () => {
    const { request, ports, calls } = fixture();
    let reads = 0;
    const result = await planMemoryAssembly(request, {
      ...ports,
      readPage: async (page) => {
        reads += 1;
        return reads > 3 ? { status: 'unavailable' } : ports.readPage(page);
      },
    });
    assert.equal(result.status, 'unavailable');
    assert.ok(calls.includes('checkpoint-metadata'));
    assert.ok(!calls.includes('materialize'));
  });

  test('should use only request-local raw history when history is off', async () => {
    const { request, ports, calls } = fixture();
    const result = assertMode(
      await planMemoryAssembly(
        {
          ...request,
          context: { mode: 'request_local' },
          history: {
            ...request.history,
            anchor: { conversationId: 'conversation-1', throughSequence: 119 },
          },
        },
        ports
      ),
      'request_local'
    );
    assert.deepEqual(result.rowIds, ['row-118', 'row-119', 'row-120']);
    assert.deepEqual(calls, ['request-local-page', 'materialize']);
  });

  test('should fall back if no currently reachable answer model qualifies after a model switch', async () => {
    const { request, ports } = fixture();
    const adjusted = {
      ...request,
      history: {
        ...request.history,
        budget: {
          ...request.history.budget,
          models: request.history.budget.models.map((model) => ({
            ...model,
            modelId: 'fixture-new-answer',
          })),
        },
      },
    };
    const result = assertMode(await planMemoryAssembly(adjusted, ports), 'bounded_fallback');
    assert.equal(result.mode, 'bounded_fallback');
    assert.equal(result.reason, 'checkpoint_unqualified');
  });

  test('should reserve more for a mismatched estimate and fall back without a valid margin', async () => {
    const { request, ports, metadata } = fixture();
    assert.equal(request.context.mode, 'stored');
    assert.equal(request.context.checkpoint.mode, 'enabled');
    for (const mismatch of [{ estimatorVersion: 'old-estimator' }, { modelFamily: 'old-family' }]) {
      const tested = {
        ...ports,
        readCheckpoint: async () =>
          /** @type {const} */ ({
            status: 'ready',
            metadata: { ...metadata, ...mismatch },
          }),
      };
      const result = assertMode(await planMemoryAssembly(request, tested), 'checkpoint_tail');
      assert.equal(result.mode, 'checkpoint_tail');
      assert.equal(result.estimatorMismatch, true);
      assert.equal(result.checkpointTokens, 33);
      assert.equal(result.estimatedInputTokens, 78);

      const fallback = assertMode(
        await planMemoryAssembly(
          {
            ...request,
            context: {
              ...request.context,
              checkpoint: { ...request.context.checkpoint, mismatchReserve: undefined },
            },
          },
          tested
        ),
        'bounded_fallback'
      );
      assert.equal(fallback.mode, 'bounded_fallback');
      assert.equal(fallback.reason, 'checkpoint_estimate_unavailable');
    }
  });

  test('should use current raw context with owner policy disabled and refuse oversized required input', async () => {
    const { request, ports, calls } = fixture();
    const fallback = assertMode(
      await planMemoryAssembly(
        {
          ...request,
          context: { mode: 'stored', checkpoint: { mode: 'disabled' } },
        },
        ports
      ),
      'bounded_fallback'
    );
    assert.equal(fallback.mode, 'bounded_fallback');
    assert.equal(fallback.reason, 'checkpoint_disabled');
    assert.ok(!calls.includes('checkpoint-metadata'));
    assert.deepEqual(
      await planMemoryAssembly(
        {
          ...request,
          history: { ...request.history, required: 200 },
        },
        ports
      ),
      {
        status: 'refused',
        reason: 'required_input_overflow',
        certainty: 'estimated',
        estimatorVersion: 'fixture-estimator-1',
        basis: {
          ceiling: 124,
          outputReserve: 10,
          toolResultReserve: 8,
          priceStepThreshold: null,
          priceStepCapApplied: false,
          models: request.history.budget.models,
          textFactors: request.history.budget.tightest.textFactors,
        },
        requiredInputTokens: 204,
        maxInputTokens: 106,
      }
    );
  });
});
