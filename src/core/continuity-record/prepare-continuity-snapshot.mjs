import { redactContinuityText } from './redact-continuity-text.mjs';

/** @typedef {import('../../ports/continuity-record.d.mts').ContinuityFoldInput} ContinuityFoldInput */
/** @typedef {import('../../ports/continuity-record.d.mts').ContinuityFoldPlan} ContinuityFoldPlan */
/** @typedef {import('../../ports/continuity-record.d.mts').ContinuityFoldUnit} ContinuityFoldUnit */
/** @typedef {import('../../ports/continuity-record.d.mts').ContinuitySnapshot} ContinuitySnapshot */
/** @typedef {import('../../ports/continuity-record.d.mts').ContinuitySnapshotResult} ContinuitySnapshotResult */
/** @typedef {import('../../ports/continuity-record.d.mts').ContinuitySource} ContinuitySource */
/** @typedef {import('../../ports/continuity-record.d.mts').ContinuityTranscriptRow} ContinuityTranscriptRow */

/**
 * Build one conversation-bound snapshot of visible, authorized, redacted sources.
 * Explicit resolver links determine which replies are current. Sequence orders the units.
 * @param {ContinuityFoldInput} input
 * @returns {ContinuitySnapshotResult}
 */
export function prepareContinuitySnapshot(input) {
  if (
    !input.conversationId ||
    !Number.isSafeInteger(input.fromSequence) ||
    !Number.isSafeInteger(input.throughSequence) ||
    input.fromSequence < 0 ||
    input.throughSequence < input.fromSequence
  )
    return { status: 'refused', reason: 'invalid_snapshot' };

  const omitted = {
    unauthorized: 0,
    private: 0,
    superseded: 0,
    unverifiedLineage: 0,
    nonTextParts: 0,
    empty: 0,
  };

  const ids = new Set();
  const sequences = new Set();
  /** @type {Map<string, { row: ContinuityTranscriptRow; source: ContinuitySource }>} */
  const eligible = new Map();
  for (const row of input.rows) {
    if (
      !row.authorized ||
      row.conversationId !== input.conversationId ||
      !Number.isSafeInteger(row.sequence) ||
      row.sequence < input.fromSequence ||
      row.sequence > input.throughSequence
    ) {
      omitted.unauthorized += 1;
      continue;
    }
    if (!row.id || ids.has(row.id) || sequences.has(row.sequence)) {
      return { status: 'refused', reason: 'invalid_snapshot' };
    }
    ids.add(row.id);
    sequences.add(row.sequence);

    if (!row.visible || (row.role !== 'user' && row.role !== 'assistant')) {
      omitted.private += 1;
      continue;
    }
    const { lineage } = row;
    if (lineage.state === 'superseded' || lineage.state === 'superseded_reply') {
      omitted.superseded += 1;
      continue;
    }
    const eligibleRole = lineage.state === 'source_event' || (
      row.role === 'user'
        ? lineage.state === 'answered' || lineage.state === 'closed'
        : lineage.state === 'current_reply' || (lineage.state === 'greeting' && row.sequence === 0));
    if (lineage.version !== 1 || !eligibleRole) {
      omitted.unverifiedLineage += 1;
      continue;
    }

    const textParts = row.parts.filter((part) => part.kind === 'text');
    omitted.nonTextParts += row.parts.length - textParts.length;
    const text = redactContinuityText(textParts.map((part) => part.text).join('\n'));
    if (!text.trim() && lineage.state !== 'source_event') {
      omitted.empty += 1;
      continue;
    }
    const trustedProvenance = row.role === 'user' ? 'authored' : 'delivered';
    eligible.set(row.id, {
      row,
      source: Object.freeze({
        id: row.id,
        sequence: row.sequence,
        speaker: row.role === 'user' ? 'visitor' : 'agent',
        text,
        tainted: textParts.some((part) => part.provenance !== trustedProvenance),
      }),
    });
  }

  /** @type {ContinuitySource[]} */
  const sources = [];
  /** @type {ContinuityFoldUnit[]} */
  const units = [];
  const linkedReplies = new Set();
  const ordered = [...eligible.values()].sort((a, b) => a.row.sequence - b.row.sequence);
  for (const { row, source } of ordered) {
    if (row.lineage.state === 'source_event') {
      units.push(Object.freeze({ kind: 'source_event', source }));
      sources.push(source);
    } else if (row.lineage.state === 'greeting') {
      units.push(Object.freeze({ kind: 'greeting', opening: source }));
      sources.push(source);
    } else if (row.lineage.state === 'closed') {
      units.push(
        Object.freeze({ kind: 'unanswered', question: source, reason: row.lineage.reason })
      );
      sources.push(source);
    } else if (row.lineage.state === 'answered') {
      sources.push(source);
      const reply = eligible.get(row.lineage.replyId);
      if (reply?.row.lineage.state === 'current_reply' && reply.row.lineage.questionId === row.id) {
        linkedReplies.add(reply.row.id);
        sources.push(reply.source);
        units.push(Object.freeze({ kind: 'answered', question: source, answer: reply.source }));
      } else {
        units.push(Object.freeze({ kind: 'question_only', question: source }));
      }
    }
  }
  for (const { row } of ordered) {
    if (row.lineage.state === 'current_reply' && !linkedReplies.has(row.id)) {
      omitted.unverifiedLineage += 1;
    }
  }

  return {
    status: 'prepared',
    snapshot: Object.freeze({
      fromSequence: input.fromSequence,
      throughSequence: input.throughSequence,
      units: Object.freeze(units),
      sources: Object.freeze(sources),
      omitted: Object.freeze(omitted),
    }),
  };
}

/**
 * Partition one already bounded snapshot oldest-first without splitting a turn.
 * The host's budget check includes any required input and prior record headroom.
 * @param {ContinuitySnapshot} snapshot
 * @param {(units: readonly ContinuityFoldUnit[]) => boolean} fits
 * @returns {ContinuityFoldPlan}
 */
export function planContinuityFolds(snapshot, fits) {
  /** @type {ContinuityFoldUnit[][]} */
  const folds = [];
  /** @type {ContinuityFoldUnit[]} */
  let fold = [];
  for (const unit of snapshot.units) {
    const candidate = [...fold, unit];
    if (fits(candidate)) {
      fold = candidate;
    } else {
      if (fold.length === 0 || !fits([unit])) {
        return { status: 'refused', reason: 'unit_over_budget' };
      }
      folds.push(fold);
      fold = [unit];
    }
  }
  if (fold.length > 0) folds.push(fold);
  return { status: 'planned', folds };
}
