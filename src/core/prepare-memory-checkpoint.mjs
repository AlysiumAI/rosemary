/** @typedef {import('../ports/contracts.d.mts').CheckpointPreparationResult} CheckpointPreparationResult */

/**
 * Prepare one already-bounded fold. The host owns the lease, admission, charge and install.
 * @template {import('../ports/contracts.d.mts').MemoryHistoryGroup} Group
 * @param {import('../ports/contracts.d.mts').CheckpointPreparation<Group>} preparation
 * @param {import('../ports/contracts.d.mts').CheckpointPreparationPorts<Group>} ports
 * @returns {Promise<CheckpointPreparationResult>}
 */
export async function prepareMemoryCheckpoint(preparation, {
  checkpoints,
  scheduler,
  writer,
  admissionAndCharge,
}) {
  const { conversationId, expectedCoveredThrough, history } = preparation;
  const lastGroup = history.at(-1);
  if (!lastGroup) return { status: 'nothing_to_fold' };

  const leaseId = await scheduler.reserve(conversationId);
  if (leaseId === null) return { status: 'busy' };

  try {
    const attemptId = await admissionAndCharge.admit(conversationId, leaseId);
    if (attemptId === null) return { status: 'admission_denied' };

    const result = await writer.write(preparation, attemptId);
    await admissionAndCharge.charge(attemptId, result.usage);
    if (result.status === 'failed' || typeof result.record !== 'string' || !result.record.trim()) {
      return { status: 'writer_failed' };
    }
    // A record covers whole groups of this history, so the next run continues after them.
    const coveredThrough = result.coveredThrough ?? lastGroup.sequence;
    if (!history.some((group) => group.sequence === coveredThrough)) {
      return { status: 'writer_failed' };
    }

    return await checkpoints.install({
      conversationId,
      leaseId,
      expectedCoveredThrough,
      coveredThrough,
      record: result.record,
    });
  } finally {
    await scheduler.release(leaseId);
  }
}
