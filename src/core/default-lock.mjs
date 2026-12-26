/** Each chat's lease, shared by every memory in this process. @type {Map<string, { leaseId: string; until: number }>} */
const leases = new Map();
let issued = 0;

/**
 * The default lock: one job per chat within this process. A lease lapses after lapseMs, a job's longest time, so a job
 * the platform cuts off can't keep the chat.
 * @param {number} lapseMs
 * @returns {import('../ports/contracts.d.mts').CheckpointSchedulerPort}
 */
export function createDefaultLock(lapseMs) {
  return {
    async reserve(conversationId) {
      if ((leases.get(conversationId)?.until ?? 0) > Date.now()) return null;
      const leaseId = `memory-lease-${++issued}`;
      leases.set(conversationId, { leaseId, until: Date.now() + lapseMs });
      return leaseId;
    },
    async release(leaseId) {
      for (const [conversationId, lease] of leases) if (lease.leaseId === leaseId) leases.delete(conversationId);
    },
  };
}
