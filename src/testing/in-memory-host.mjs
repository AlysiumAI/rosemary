/** @typedef {import('../ports/contracts.d.mts').Checkpoint} Checkpoint */
/** @typedef {import('../ports/contracts.d.mts').InMemoryHost} InMemoryHost */
/** @typedef {import('../ports/contracts.d.mts').WriterPort} WriterPort */
/** @typedef {import('../ports/contracts.d.mts').WriterUsage} WriterUsage */

/**
 * An in-memory fixture for a single authorized conversation.
 * @param {string} conversationId
 * @param {WriterPort} writer
 * @returns {InMemoryHost}
 */
export function createInMemoryHost(conversationId, writer) {
  /** @type {Checkpoint | undefined} */
  let checkpoint;
  /** @type {string | undefined} */
  let activeLease;
  let nextLease = 0;
  let revoked = false;
  const admittedAttempts = new Set();
  /** @type {WriterUsage[]} */
  const chargedUsage = [];

  return {
    writer,
    checkpoints: {
      async load(requestedConversation, checkpointId) {
        if (requestedConversation !== conversationId || revoked) return { status: 'revoked' };
        if (!checkpoint) return { status: 'missing' };
        if (checkpointId !== checkpoint.id) return { status: 'stale' };
        return { status: 'ready', checkpoint: { ...checkpoint } };
      },

      async install(candidate) {
        if (candidate.conversationId !== conversationId || revoked) return { status: 'revoked' };
        const currentCoveredThrough = checkpoint?.coveredThrough ?? 0;
        if (
          candidate.leaseId !== activeLease ||
          candidate.expectedCoveredThrough !== currentCoveredThrough ||
          candidate.coveredThrough <= currentCoveredThrough
        ) {
          return { status: 'stale' };
        }

        checkpoint = {
          id: `checkpoint-${candidate.coveredThrough}`,
          coveredThrough: candidate.coveredThrough,
          record: candidate.record,
        };
        return { status: 'installed', checkpointId: checkpoint.id };
      },
    },
    scheduler: {
      async reserve(requestedConversation) {
        if (requestedConversation !== conversationId || activeLease !== undefined) return null;
        activeLease = `lease-${++nextLease}`;
        return activeLease;
      },

      async release(leaseId) {
        if (leaseId === activeLease) {
          admittedAttempts.delete(`attempt-${leaseId}`);
          activeLease = undefined;
        }
      },
    },
    admissionAndCharge: {
      async admit(requestedConversation, leaseId) {
        if (requestedConversation !== conversationId || revoked || leaseId !== activeLease) {
          return null;
        }
        const attemptId = `attempt-${leaseId}`;
        admittedAttempts.add(attemptId);
        return attemptId;
      },

      async charge(attemptId, usage) {
        if (!admittedAttempts.delete(attemptId)) {
          throw new Error('Fixture charge requires an uncharged admission.');
        }
        chargedUsage.push({ ...usage });
      },
    },
    revoke() {
      revoked = true;
      checkpoint = undefined;
    },
    charges() {
      return chargedUsage.map((usage) => ({ ...usage }));
    },
  };
}
