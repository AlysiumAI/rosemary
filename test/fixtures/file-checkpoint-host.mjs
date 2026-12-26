import assert from 'node:assert/strict';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { planMemoryTurn, prepareMemoryCheckpoint } from '@alysium/rosemary/core';

/** @typedef {import('@alysium/rosemary/core').Checkpoint} Checkpoint */
/** @typedef {import('@alysium/rosemary/core').WriterUsage} WriterUsage */
/** @typedef {{
 *   turn: import('@alysium/rosemary/core').MemoryTurn,
 *   fold: import('@alysium/rosemary/core').CheckpointPreparation,
 *   writerLimits: { maxInputTokens: number, maxOutputTokens: number, maxRecordBytes: number },
 * }} HostInput */
/** @typedef {{
 *   checkpoint: Checkpoint | null,
 *   writes: { attemptId: string, modelId: string, sequences: number[] }[],
 *   charges: { attemptId: string, usage: WriterUsage }[],
 * }} Store */

const [phase, directory] = process.argv.slice(2);
assert.ok(directory && (phase === 'prepare' || phase === 'plan'));
/** @type {HostInput} */
const { turn, fold, writerLimits } = JSON.parse(await readFile(join(directory, 'input.json'), 'utf8'));
const storePath = join(directory, 'checkpoint.json');
const canUseCheckpoint = async () => (await readFile(join(directory, 'authority'), 'utf8')) === 'active';

if (phase === 'prepare') {
  /** @type {Store} */
  const store = { checkpoint: null, writes: [], charges: [] };
  /** @type {string | null} */
  let activeLease = null;
  /** @type {string | null} */
  let admittedAttempt = null;

  // The test runs one worker at a time. Replace the file atomically when publishing a store change.
  async function persist() {
    const next = `${storePath}.next`;
    await writeFile(next, JSON.stringify(store));
    await rename(next, storePath);
  }

  const result = await prepareMemoryCheckpoint(fold, {
    scheduler: {
      async reserve(conversationId) {
        assert.equal(conversationId, turn.conversationId);
        assert.equal(activeLease, null);
        activeLease = 'file-lease';
        return activeLease;
      },
      async release(leaseId) {
        assert.equal(leaseId, activeLease);
        activeLease = null;
        admittedAttempt = null;
      },
    },
    admissionAndCharge: {
      async admit(conversationId, leaseId) {
        assert.equal(conversationId, turn.conversationId);
        assert.equal(leaseId, activeLease);
        assert.equal(admittedAttempt, null);
        if (!(await canUseCheckpoint())) return null;
        admittedAttempt = 'file-attempt';
        return admittedAttempt;
      },
      async charge(attemptId, usage) {
        assert.equal(attemptId, admittedAttempt);
        assert.equal(attemptId, store.writes[0]?.attemptId);
        assert.equal(store.charges.length, 0);
        store.charges.push({ attemptId, usage });
        await persist();
      },
    },
    writer: {
      async write(preparation, attemptId) {
        assert.deepEqual(preparation, fold);
        assert.equal(attemptId, admittedAttempt);
        assert.equal(store.writes.length, 0);
        const usage = { inputTokens: 2 + preparation.history.length * 4, outputTokens: 2 };
        assert.ok(usage.inputTokens <= writerLimits.maxInputTokens);
        assert.ok(usage.outputTokens <= writerLimits.maxOutputTokens);
        store.writes.push({
          attemptId,
          modelId: preparation.modelId,
          sequences: preparation.history.map(({ sequence }) => sequence),
        });
        await persist();
        return { status: 'written', record: 'The first two exchanges are durable.', usage };
      },
    },
    checkpoints: {
      async install(candidate) {
        if (candidate.conversationId !== turn.conversationId || !(await canUseCheckpoint())) {
          return { status: 'revoked' };
        }
        const coveredThrough = store.checkpoint?.coveredThrough ?? 0;
        if (candidate.leaseId !== activeLease || candidate.expectedCoveredThrough !== coveredThrough ||
            candidate.coveredThrough <= coveredThrough) {
          return { status: 'stale' };
        }
        assert.equal(store.charges[0]?.attemptId, admittedAttempt);
        assert.ok(Buffer.byteLength(candidate.record) <= writerLimits.maxRecordBytes);
        store.checkpoint = {
          id: `file-checkpoint-${candidate.coveredThrough}`,
          coveredThrough: candidate.coveredThrough,
          record: candidate.record,
        };
        await persist();
        return { status: 'installed', checkpointId: store.checkpoint.id };
      },
    },
  });
  assert.equal(activeLease, null);
  assert.equal(admittedAttempt, null);
  process.stdout.write(JSON.stringify(result));
} else {
  const plan = await planMemoryTurn(turn, {
    estimator: {
      version: 'file-host-estimator-v1',
      estimateInputTokens({ modelId, requiredInput, history, checkpoint }) {
        assert.equal(modelId, turn.modelId);
        assert.equal(requiredInput, turn.requiredInput);
        return 4 + history.length * 3 + (checkpoint ? 2 : 0);
      },
    },
    checkpoints: {
      async load(conversationId, checkpointId) {
        if (conversationId !== turn.conversationId || !(await canUseCheckpoint())) {
          return { status: 'revoked' };
        }
        /** @type {Store} */
        const { checkpoint } = JSON.parse(await readFile(storePath, 'utf8'));
        if (!checkpoint) return { status: 'missing' };
        if (checkpoint.id !== checkpointId) return { status: 'stale' };
        return { status: 'ready', checkpoint };
      },
    },
  });
  process.stdout.write(JSON.stringify(plan));
}
