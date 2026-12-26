import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import './fixtures/offline-gateway-fetch.mjs';
import './user-history.test.mjs';
import './verbatim-turn.test.mjs';
import './history-freshness.test.mjs';
import './search-answer.test.mjs';
import './anthropic-answer.test.mjs';
import './posthog.test.mjs';
import './budgets.test.mjs';
import './conversation-spend.test.mjs';
import './retrieval.test.mjs';
import './checkpoint-assembly.test.mjs';
import './continuity-record.test.mjs';
import './continuity-sizing.test.mjs';
import './continuity-writer.test.mjs';
import './conversation-recall.test.mjs';
import './conversation-search.test.mjs';
import './history-selection.test.mjs';
import './model-facts.test.mjs';
import './prompt-cache.test.mjs';
import './host-planners.test.mjs';
import './recent-message-limit.test.mjs';
import './subpaths.test.mjs';
import './front-door.test.mjs';
import './front-door-search.test.mjs';
import './front-door-count.test.mjs';
import './input-policy.test.mjs';
import './transport.test.mjs';
import './front-door-compaction.test.mjs';
import './never-fail.test.mjs';
import './withdrawals.test.mjs';
import './real-records.test.mjs';
import './default-token-estimator.test.mjs';
import './compaction-window.test.mjs';
import './source-events.test.mjs';
import './store-test-kit.test.mjs';
import './npm-release.test.mjs';

import {
  MEMORY_HOST_CONTRACT_VERSION, MEMORY_HOST_PORT_STATUS, planMemoryBudget, planMemoryTurn, prepareMemoryCheckpoint,
} from '@alysium/rosemary/core';
import { createInMemoryHost } from '@alysium/rosemary/testing';

const history = [
  { sequence: 1, user: 'First question', assistant: 'First answer' },
  { sequence: 2, user: 'Second question', assistant: 'Second answer' },
  { sequence: 3, user: 'Third question', assistant: 'Third answer' },
  { sequence: 4, user: 'Fourth question', assistant: 'Fourth answer' },
];

/** @type {import('@alysium/rosemary/core').MemoryTurn} */
const turn = {
  conversationId: 'fixture-conversation',
  modelId: 'fixture/answering',
  mode: 'recent',
  requiredInput: 'Answer the current question.',
  maxInputTokens: 10,
  history,
};

/** @type {import('@alysium/rosemary/core').TokenEstimatorPort} */
const estimator = {
  version: 'fixture-estimate-v1',
  estimateInputTokens: ({ history, checkpoint }) => {
    const historyTokens = history.reduce((total, entry) => total + (entry.sequence < 3 ? 5 : 3), 0);
    return 4 + historyTokens + (checkpoint ? 2 : 0);
  },
};

/** @type {import('@alysium/rosemary/core').CheckpointReadPort} */
const noCheckpoint = {
  load: async () => {
    assert.fail('Recent does not need a checkpoint');
  },
};

test('should keep a bounded chronological suffix and the whole required input when Recent is requested', async () => {
  const plan = await planMemoryTurn(turn, { estimator, checkpoints: noCheckpoint });

  assert.ok(plan.status === 'ready');
  assert.equal(plan.mode, 'recent');
  assert.equal(plan.selection.state, 'budget_limited');
  assert.equal(plan.estimatorVersion, 'fixture-estimate-v1');
  assert.equal(plan.estimatedInputTokens, 10);
  assert.equal(plan.requiredInput, 'Answer the current question.');
  assert.deepEqual(
    plan.history.map((entry) => entry.sequence),
    [3, 4]
  );
});

/** @type {import('@alysium/rosemary/core').MemoryTurn} */
const compactTurn = {
  ...turn,
  mode: 'compaction',
  checkpointId: 'fixture-checkpoint',
  maxInputTokens: 12,
};

/** @type {import('@alysium/rosemary/core').Checkpoint} */
const checkpoint = {
  id: 'fixture-checkpoint',
  coveredThrough: 2,
  record: 'Summary of the first two exchanges.',
};

/** @type {import('@alysium/rosemary/core').CheckpointReadPort} */
const authorizedCheckpoint = {
  load: async (conversationId, checkpointId) => {
    assert.equal(conversationId, 'fixture-conversation');
    assert.equal(checkpointId, 'fixture-checkpoint');
    return { status: 'ready', checkpoint };
  },
};

test('should combine an authorized checkpoint with only the uncovered raw tail when Compaction fits', async () => {
  const plan = await planMemoryTurn(compactTurn, { estimator, checkpoints: authorizedCheckpoint });

  assert.ok(plan.status === 'ready' && plan.mode === 'compaction');
  assert.equal(plan.estimatorVersion, 'fixture-estimate-v1');
  assert.deepEqual(plan.checkpoint, checkpoint);
  assert.equal(plan.estimatedInputTokens, 12);
  assert.deepEqual(
    plan.history.map((entry) => entry.sequence),
    [3, 4]
  );
});

test('should return bounded raw history without a checkpoint when the host revokes authority', async () => {
  const plan = await planMemoryTurn(
    { ...compactTurn, maxInputTokens: 10 },
    {
      estimator,
      checkpoints: { load: async () => ({ status: 'revoked' }) },
    }
  );

  assert.ok(plan.status === 'ready' && plan.mode === 'fallback');
  assert.equal(plan.fallbackReason, 'checkpoint_revoked');
  assert.equal(plan.estimatorVersion, 'fixture-estimate-v1');
  assert.equal(plan.estimatedInputTokens, 10);
  assert.deepEqual(
    plan.history.map((entry) => entry.sequence),
    [3, 4]
  );
  assert.equal('checkpoint' in plan, false);
});

test('should prepare, reopen and revoke a checkpoint across independent file-host processes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'rosemary-durable-host-'));
  const inputPath = join(directory, 'input.json');
  const authorityPath = join(directory, 'authority');
  const storePath = join(directory, 'checkpoint.json');
  const host = fileURLToPath(new URL('./fixtures/file-checkpoint-host.mjs', import.meta.url));

  /**
   * @param {'prepare' | 'plan'} phase
   * @returns {import('@alysium/rosemary/core').CheckpointPreparationResult | import('@alysium/rosemary/core').MemoryTurnPlan}
   */
  const runHost = (phase) => {
    const output = execFileSync(
      process.execPath,
      [host, phase, directory],
      { cwd: directory, encoding: 'utf8', timeout: 10_000 }
    );
    return JSON.parse(output);
  };

  try {
    const hostTurn = { ...compactTurn, modelId: 'file-host/answer', maxInputTokens: 12 };
    const fold = {
      conversationId: hostTurn.conversationId,
      modelId: 'file-host/writer',
      expectedCoveredThrough: 0,
      history: history.slice(0, 2),
    };
    const writerLimits = { maxInputTokens: 10, maxOutputTokens: 2, maxRecordBytes: 64 };
    await writeFile(inputPath, JSON.stringify({ turn: hostTurn, fold, writerLimits }));
    await writeFile(authorityPath, 'active');
    await assert.rejects(readFile(storePath), { code: 'ENOENT' });

    const installed = runHost('prepare');
    assert.ok(installed.status === 'installed');
    const stored = await readFile(storePath, 'utf8');
    const storedCheckpoint = {
      id: 'file-checkpoint-2',
      coveredThrough: 2,
      record: 'The first two exchanges are durable.',
    };
    assert.equal(installed.checkpointId, storedCheckpoint.id);
    assert.deepEqual(JSON.parse(stored), {
      checkpoint: storedCheckpoint,
      writes: [{ attemptId: 'file-attempt', modelId: fold.modelId, sequences: [1, 2] }],
      charges: [{ attemptId: 'file-attempt', usage: { inputTokens: 10, outputTokens: 2 } }],
    });
    assert.ok(Buffer.byteLength(storedCheckpoint.record) <= writerLimits.maxRecordBytes);

    // Supply the exact reference returned by preparation to both fresh readers.
    await writeFile(inputPath, JSON.stringify({ turn: { ...hostTurn, checkpointId: installed.checkpointId }, fold, writerLimits }));
    const tail = history.slice(2);
    // Compaction reports by default when it is due: at 80% of the 12-token limit.
    const dueAt = (/** @type {number} */ estimatedConversationTokens) => ({ target: null, percentOfLimit: 80, hardLimitTokens: 12,
      hardLimitSetBy: 'host_budget', thresholdTokens: 9, setBy: 'percent', raisedFrom: null, estimatedConversationTokens, due: true });
    const expected = {
      status: 'ready',
      estimatorVersion: 'file-host-estimator-v1',
      requiredInput: hostTurn.requiredInput,
      history: tail,
    };
    assert.deepEqual(runHost('plan'), {
      ...expected,
      mode: 'compaction',
      estimatedInputTokens: hostTurn.maxInputTokens,
      checkpoint: storedCheckpoint,
      selection: { state: 'intact', included: 2, omitted: 0 },
      compactionWindow: dueAt(12),
    });

    // Simulate changed host authority while the old checkpoint bytes are still present.
    await writeFile(authorityPath, 'revoked');
    assert.deepEqual(runHost('plan'), {
      ...expected,
      mode: 'fallback',
      fallbackReason: 'checkpoint_revoked',
      estimatedInputTokens: 10,
      selection: { state: 'budget_limited', included: 2, omitted: 2 },
      compactionWindow: dueAt(16),
    });
    assert.equal(await readFile(storePath, 'utf8'), stored);
  } finally {
    for (const path of [inputPath, authorityPath, storePath, `${storePath}.next`]) {
      await rm(path, { force: true });
    }
    await rmdir(directory);
  }
});

test('should return bounded raw history when the host reports a stale checkpoint', async () => {
  const plan = await planMemoryTurn(
    { ...compactTurn, maxInputTokens: 7 },
    {
      estimator,
      checkpoints: { load: async () => ({ status: 'stale' }) },
    }
  );

  assert.ok(plan.status === 'ready' && plan.mode === 'fallback');
  assert.equal(plan.fallbackReason, 'checkpoint_stale');
  assert.equal(plan.estimatorVersion, 'fixture-estimate-v1');
  assert.equal(plan.estimatedInputTokens, 7);
  assert.deepEqual(
    plan.history.map((entry) => entry.sequence),
    [4]
  );
  assert.equal('checkpoint' in plan, false);
});

test('should use the same bounded fallback when the optional checkpoint read throws or rejects', async () => {
  const request = {
    ...compactTurn,
    modelId: 'fixture/model',
    maxInputTokens: 3,
    history: history.slice(0, 2),
  };
  /** @type {import('@alysium/rosemary/core').TokenEstimatorPort} */
  const estimate = {
    version: 'fixture-read-failure-v1',
    estimateInputTokens: ({ modelId, history }) => {
      assert.equal(modelId, request.modelId);
      return 1 + 2 * history.length;
    },
  };
  /** @type {import('@alysium/rosemary/core').CheckpointReadPort['load'][]} */
  const loads = [
    async () => ({ status: 'unavailable' }),
    () => { throw new Error('Synthetic private store error'); },
    async () => { throw new Error('Synthetic private store rejection'); },
  ];
  for (const load of loads) {
    assert.deepEqual(await planMemoryTurn(request, { estimator: estimate, checkpoints: { load } }), {
      status: 'ready',
      mode: 'fallback',
      fallbackReason: 'checkpoint_unavailable',
      estimatorVersion: 'fixture-read-failure-v1',
      requiredInput: request.requiredInput,
      estimatedInputTokens: 3,
      history: [history[1]],
      selection: { state: 'budget_limited', included: 1, omitted: 1 },
      compactionWindow: { target: null, percentOfLimit: 80, hardLimitTokens: 3, hardLimitSetBy: 'host_budget', thresholdTokens: 2,
        setBy: 'percent', raisedFrom: null, estimatedConversationTokens: 5, due: true },
    });
  }
});

test('should fail closed when the estimator cannot certify the fallback input', async () => {
  const plan = await planMemoryTurn(compactTurn, {
    estimator: {
      version: 'fixture-unavailable-v1',
      estimateInputTokens: ({ history }) => (history.length === 0 ? 4 : Number.NaN),
    },
    checkpoints: { load: async () => ({ status: 'revoked' }) },
  });

  assert.deepEqual(plan, {
    status: 'refused',
    reason: 'budget_unavailable',
    estimatorVersion: 'fixture-unavailable-v1',
  });
});
test('should fall back within the same input ceiling when the checkpoint and raw tail exceed it', async () => {
  const plan = await planMemoryTurn(
    { ...compactTurn, maxInputTokens: 7 },
    {
      estimator,
      checkpoints: authorizedCheckpoint,
    }
  );

  assert.ok(plan.status === 'ready' && plan.mode === 'fallback');
  assert.equal(plan.fallbackReason, 'checkpoint_over_budget');
  assert.equal(plan.estimatorVersion, 'fixture-estimate-v1');
  assert.equal(plan.estimatedInputTokens, 7);
  assert.deepEqual(
    plan.history.map((entry) => entry.sequence),
    [4]
  );
  assert.equal('checkpoint' in plan, false);
});

test('should refuse intact required input that exceeds the ceiling before loading any checkpoint', async () => {
  const plan = await planMemoryTurn(
    { ...compactTurn, maxInputTokens: 3 },
    {
      estimator,
      checkpoints: noCheckpoint,
    }
  );

  assert.deepEqual(plan, {
    status: 'refused',
    reason: 'required_input_overflow',
    estimatorVersion: 'fixture-estimate-v1',
  });
});

/** @type {import('@alysium/rosemary/core').CheckpointPreparation} */
const preparation = {
  conversationId: 'fixture-conversation',
  modelId: 'fixture/writer',
  expectedCoveredThrough: 0,
  history: history.slice(0, 2),
};

/** @type {import('@alysium/rosemary/core').WriterPort} */
const writer = {
  write: async (fold, attemptId) => {
    assert.ok(attemptId.startsWith('attempt-'));
    assert.equal(fold.modelId, 'fixture/writer');
    assert.deepEqual(
      fold.history.map((entry) => entry.sequence),
      [1, 2]
    );
    return {
      status: 'written',
      record: 'Summary of the first two exchanges.',
      usage: { inputTokens: 10, outputTokens: 2 },
    };
  },
};

test('should prepare and load a simulated checkpoint through the leased host ports', async () => {
  const host = createInMemoryHost(preparation.conversationId, writer);
  const result = await prepareMemoryCheckpoint(preparation, host);

  assert.ok(result.status === 'installed');
  assert.deepEqual(host.charges(), [{ inputTokens: 10, outputTokens: 2 }]);
  const plan = await planMemoryTurn(
    { ...compactTurn, checkpointId: result.checkpointId },
    {
      estimator,
      checkpoints: host.checkpoints,
    }
  );
  assert.ok(plan.status === 'ready' && plan.mode === 'compaction');
  assert.equal(plan.estimatorVersion, 'fixture-estimate-v1');
  assert.equal(plan.checkpoint.coveredThrough, 2);
  assert.deepEqual(
    plan.history.map((entry) => entry.sequence),
    [3, 4]
  );

  host.revoke();
  const fallback = await planMemoryTurn(
    { ...compactTurn, checkpointId: result.checkpointId },
    {
      estimator,
      checkpoints: host.checkpoints,
    }
  );
  assert.ok(fallback.status === 'ready' && fallback.mode === 'fallback');
  assert.equal(fallback.fallbackReason, 'checkpoint_revoked');
  assert.equal('checkpoint' in fallback, false);
});

test('should charge consumed writer tokens and install nothing when the fixture writer fails', async () => {
  const host = createInMemoryHost(preparation.conversationId, {
    write: async () => ({
      status: 'failed',
      usage: { inputTokens: 10, outputTokens: 1 },
    }),
  });

  assert.deepEqual(await prepareMemoryCheckpoint(preparation, host), { status: 'writer_failed' });
  assert.deepEqual(host.charges(), [{ inputTokens: 10, outputTokens: 1 }]);
  assert.deepEqual(await host.checkpoints.load(preparation.conversationId, 'checkpoint-2'), {
    status: 'missing',
  });
});

for (const [label, blankRecord, outputTokens] of /** @type {const} */ ([
  ['empty', '', 0],
  ['whitespace', '\t \r\n\u00a0', 1],
])) {
  test('should reject a blank writer record (' + label + ') and preserve the prior checkpoint', async () => {
    const record = '  {"version":1,"fact":"The first two exchanges remain covered."}\n';
    let writerCalls = 0;
    let installCalls = 0;
    let releasedLeases = 0;
    const firstUsage = { inputTokens: 10, outputTokens: 2 };
    const blankUsage = { inputTokens: 8, outputTokens };
    const host = createInMemoryHost(preparation.conversationId, {
      write: async () => {
        writerCalls += 1;
        return writerCalls === 1
          ? { status: 'written', record, usage: firstUsage }
          : { status: 'written', record: blankRecord, usage: blankUsage };
      },
    });
    /** @type {import('@alysium/rosemary/core').CheckpointPreparationPorts} */
    const ports = {
      ...host,
      checkpoints: {
        async install(candidate) {
          installCalls += 1;
          return host.checkpoints.install(candidate);
        },
      },
      scheduler: {
        ...host.scheduler,
        async release(leaseId) {
          releasedLeases += 1;
          await host.scheduler.release(leaseId);
        },
      },
    };

    const installed = await prepareMemoryCheckpoint(preparation, ports);
    assert.ok(installed.status === 'installed');
    const next = { ...preparation, expectedCoveredThrough: 2, history: history.slice(2) };
    assert.deepEqual(await prepareMemoryCheckpoint(next, ports), { status: 'writer_failed' });
    assert.equal(writerCalls, 2);
    assert.equal(installCalls, 1);
    assert.equal(releasedLeases, 2);
    assert.deepEqual(host.charges(), [firstUsage, blankUsage]);

    const nextLease = await host.scheduler.reserve(preparation.conversationId);
    assert.ok(nextLease);
    await host.scheduler.release(nextLease);

    const plan = await planMemoryTurn(
      { ...compactTurn, checkpointId: installed.checkpointId },
      { estimator, checkpoints: host.checkpoints }
    );
    assert.ok(plan.status === 'ready' && plan.mode === 'compaction');
    assert.deepEqual(plan.checkpoint, { id: installed.checkpointId, coveredThrough: 2, record });
    assert.equal(plan.requiredInput, compactTurn.requiredInput);
    assert.deepEqual(plan.history, history.slice(2));
  });

  test('should use bounded Recent when a blank checkpoint record (' + label + ') already exists', async () => {
    const request = { ...compactTurn, maxInputTokens: 10 };
    const loaded = { ...checkpoint, coveredThrough: 4, record: blankRecord };
    const plan = await planMemoryTurn(request, {
      estimator,
      checkpoints: { load: async () => ({ status: 'ready', checkpoint: loaded }) },
    });

    assert.deepEqual(plan, {
      status: 'ready',
      mode: 'fallback',
      fallbackReason: 'checkpoint_stale',
      estimatorVersion: estimator.version,
      estimatedInputTokens: 10,
      requiredInput: request.requiredInput,
      history: history.slice(2),
      selection: { state: 'budget_limited', included: 2, omitted: 2 },
      compactionWindow: { target: null, percentOfLimit: 80, hardLimitTokens: 10, hardLimitSetBy: 'host_budget', thresholdTokens: 8,
        setBy: 'percent', raisedFrom: null, estimatedConversationTokens: 20, due: true },
    });
  });
}

test('should expose contract v1 and what the front door binds to each port', () => {
  assert.equal(MEMORY_HOST_CONTRACT_VERSION, '1.0.0');
  assert.deepEqual(MEMORY_HOST_PORT_STATUS, {
    // The SDK's estimate, the in-process lock, the default writer around the app's generate, and the default admission.
    tokenEstimator: { status: 'sdk-default' },
    // The front door takes the app's history as it is.
    selector: { status: 'fixture-only' },
    // The app's store and message index.
    checkpointStore: { status: 'app-supplied' },
    scheduler: { status: 'sdk-default' },
    writer: { status: 'sdk-default' },
    admissionAndCharge: { status: 'sdk-default' },
    conversationSearch: { status: 'app-supplied' },
  });
});

/** @typedef {import('@alysium/rosemary/core').MemoryBudgetModel} MemoryBudgetModel */
/** @typedef {import('@alysium/rosemary/core').MemoryBudgetRequest<number>} TokenBudgetRequest */

/** @type {MemoryBudgetModel} */
const budgetPrimary = {
  modelId: 'fixture/primary',
  ceilingState: 'verified',
  calibrationFamily: 'primary',
  priceStep: { state: 'threshold', threshold: 900 },
};

/** @type {MemoryBudgetModel} */
const budgetBackup = {
  modelId: 'fixture/backup',
  ceilingState: 'seeded',
  calibrationFamily: 'backup',
  priceStep: { state: 'threshold', threshold: 450 },
};

/** @type {TokenBudgetRequest} */
const budgetRequest = {
  tightest: { ceiling: 800, textFactors: { prose: 1.4, structured: 1.2, code: 1.3 } },
  models: [budgetPrimary, budgetBackup],
  conservativeFallbackCeiling: 200,
  requiredInput: 200,
  outputReserve: 100,
  toolResultReserve: 60,
};

/** @type {import('@alysium/rosemary/core').MemoryBudgetEstimator<number>} */
const budgetEstimator = {
  version: 'fixture-budget-estimate-v1',
  estimateInput: (input, { textFactors }) => ({
    estimate: Math.ceil(input * textFactors.prose * 1.25),
    estimatorVersion: 'fixture-budget-estimate-v1',
  }),
};

/** @type {import('@alysium/rosemary/core').MemoryBudgetEstimator<number>} */
const countedEstimator = {
  version: 'fixture-count-v1',
  estimateInput: (estimate) => ({ estimate, estimatorVersion: 'fixture-count-v1' }),
};

test('should tighten the prompt budget when the serving set gains a denser, cheaper backup', () => {
  const primaryOnly = planMemoryBudget(
    {
      ...budgetRequest,
      tightest: { ceiling: 1_100, textFactors: { prose: 1, structured: 1.2, code: 1.1 } },
      models: [budgetPrimary],
    },
    budgetEstimator
  );
  const plan = planMemoryBudget(budgetRequest, budgetEstimator);

  assert.ok(primaryOnly.status === 'ready');
  assert.equal(primaryOnly.requiredInputTokens, 250);
  assert.equal(primaryOnly.maxInputTokens, 899);

  assert.ok(plan.status === 'ready');
  assert.equal(plan.estimatorVersion, 'fixture-budget-estimate-v1');
  assert.equal(plan.requiredInputTokens, 350);
  assert.equal(plan.maxInputTokens, 449);
  assert.equal(plan.remainingHistoryTokens, 99);
  assert.equal(plan.basis.priceStepThreshold, 450);
  assert.equal(plan.basis.priceStepCapApplied, true);
  assert.equal(plan.basis.outputReserve, 100);
  assert.equal(plan.basis.toolResultReserve, 60);
});

test('should accept exactly one token below the price step and refuse required input at the step', () => {
  const input = planMemoryBudget({ ...budgetRequest, requiredInput: 449 }, countedEstimator);
  const overflow = planMemoryBudget({ ...budgetRequest, requiredInput: 450 }, countedEstimator);

  assert.ok(input.status === 'ready');
  assert.equal(input.remainingHistoryTokens, 0);
  assert.ok(overflow.status === 'refused' && overflow.reason === 'required_input_overflow');
  assert.equal(overflow.requiredInputTokens, 450);
  assert.equal(overflow.maxInputTokens, 449);
});

test('should honor the tighter window on a downgrade and reserve output and tools independently', () => {
  const plan = planMemoryBudget(
    {
      ...budgetRequest,
      tightest: { ...budgetRequest.tightest, ceiling: 310 },
      requiredInput: 150,
    },
    countedEstimator
  );
  assert.ok(plan.status === 'ready');
  assert.equal(plan.maxInputTokens, 150);
  assert.equal(plan.remainingHistoryTokens, 0);
  assert.equal(plan.basis.priceStepCapApplied, false);

  const overflow = planMemoryBudget(
    {
      ...budgetRequest,
      tightest: { ...budgetRequest.tightest, ceiling: 159 },
      requiredInput: 0,
    },
    countedEstimator
  );
  assert.ok(overflow.status === 'refused' && overflow.reason === 'required_input_overflow');
  assert.equal(overflow.requiredInputTokens, 0);
});

test('should preserve the host-capped stale ceiling with estimated certainty', () => {
  const plan = planMemoryBudget(
    {
      ...budgetRequest,
      tightest: { ...budgetRequest.tightest, ceiling: 350 },
      models: [{ ...budgetPrimary, ceilingState: 'stale', priceStep: { state: 'none_published' } }],
      requiredInput: 120,
    },
    countedEstimator
  );

  assert.ok(plan.status === 'ready');
  assert.equal(plan.certainty, 'estimated');
  assert.equal(plan.basis.ceiling, 350);
  assert.equal(plan.basis.models[0].ceilingState, 'stale');
  assert.equal(plan.basis.priceStepThreshold, null);
  assert.equal(plan.maxInputTokens, 190);
});

test('should cap unknown price steps at the reviewed fallback while reporting uncertain model basis', () => {
  const missingCalibration = {
    ...budgetBackup,
    calibrationFamily: null,
    priceStep: /** @type {const} */ ({ state: 'unknown' }),
  };
  const plan = planMemoryBudget(
    {
      ...budgetRequest,
      models: [budgetPrimary, missingCalibration],
      requiredInput: 180,
    },
    countedEstimator
  );

  assert.ok(plan.status === 'ready');
  assert.equal(plan.certainty, 'estimated');
  assert.equal(plan.maxInputTokens, 199);
  assert.equal(plan.remainingHistoryTokens, 19);
  assert.equal(plan.basis.priceStepThreshold, 200);
  assert.equal(plan.basis.models[1].calibrationFamily, null);
  assert.equal(plan.basis.models[1].priceStep.state, 'unknown');
});

test('should consume the host conservative window for a model with an inactive or missing row', () => {
  for (const ceilingState of /** @type {const} */ (['inactive', 'missing'])) {
    const plan = planMemoryBudget(
      {
        ...budgetRequest,
        tightest: { ...budgetRequest.tightest, ceiling: 200 },
        models: [{ ...budgetPrimary, ceilingState, calibrationFamily: null }],
        requiredInput: 30,
      },
      countedEstimator
    );

    assert.ok(plan.status === 'ready');
    assert.equal(plan.certainty, 'estimated');
    assert.equal(plan.maxInputTokens, 40);
    assert.equal(plan.basis.models[0].ceilingState, ceilingState);
  }
});

test('should count the widest attachment bounds through the injected estimator exactly once', () => {
  /** @type {readonly { kind: 'prose' | 'image' | 'pdf'; quantity: number }[]} */
  const requiredInput = [
    { kind: 'prose', quantity: 80 },
    { kind: 'image', quantity: 1 },
    { kind: 'pdf', quantity: 2 },
  ];
  const plan = planMemoryBudget(
    { ...budgetRequest, requiredInput },
    {
      version: 'fixture-modalities-v1',
      estimateInput: (parts, { models, textFactors }) => {
        const includesBackup = models.some(({ modelId }) => modelId === 'fixture/backup');
        const counts = {
          prose: (/** @type {number} */ tokens) => Math.ceil(tokens * textFactors.prose * 1.25),
          image: (/** @type {number} */ count) => count * (includesBackup ? 120 : 80),
          pdf: (/** @type {number} */ pages) => pages * (includesBackup ? 40 : 30),
        };
        return {
          estimate: parts.reduce((total, part) => total + counts[part.kind](part.quantity), 0),
          estimatorVersion: 'fixture-modalities-v1',
        };
      },
    }
  );

  assert.ok(plan.status === 'ready');
  assert.equal(plan.requiredInputTokens, 340);
  assert.equal(plan.remainingHistoryTokens, 109);
});

test('should refuse unavailable bounds or price evidence before requesting an estimate', () => {
  /** @type {import('@alysium/rosemary/core').MemoryBudgetEstimator<number>} */
  const unusedEstimator = {
    version: 'fixture-unavailable-v1',
    estimateInput: () => assert.fail('Unbounded input must be refused before estimating'),
  };
  const unavailable = [
    { ...budgetRequest, tightest: { ...budgetRequest.tightest, ceiling: null } },
    { ...budgetRequest, tightest: { ...budgetRequest.tightest, textFactors: null } },
    {
      ...budgetRequest,
      models: [{ ...budgetPrimary, priceStep: /** @type {const} */ ({ state: 'unknown' }) }],
      conservativeFallbackCeiling: null,
    },
    {
      ...budgetRequest,
      models: [
        {
          ...budgetPrimary,
          priceStep: /** @type {const} */ ({ state: 'threshold', threshold: 0 }),
        },
      ],
    },
    { ...budgetRequest, outputReserve: -1 },
    { ...budgetRequest, models: [] },
  ];
  for (const request of unavailable) {
    assert.deepEqual(planMemoryBudget(request, unusedEstimator), {
      status: 'refused',
      reason: 'budget_unavailable',
      certainty: 'unavailable',
      estimatorVersion: 'fixture-unavailable-v1',
    });
  }
});

test('should refuse an unavailable estimate or an estimate from a different active version', () => {
  for (const [estimate, estimatorVersion] of /** @type {const} */ ([
    [null, 'fixture-count-v1'],
    [10.5, 'fixture-count-v1'],
    [120, 'retired-count-v1'],
  ])) {
    assert.deepEqual(
      planMemoryBudget(budgetRequest, {
        ...countedEstimator,
        estimateInput: () => ({ estimate, estimatorVersion }),
      }),
      {
        status: 'refused',
        reason: 'budget_unavailable',
        certainty: 'unavailable',
        estimatorVersion: 'fixture-count-v1',
      }
    );
  }
});
