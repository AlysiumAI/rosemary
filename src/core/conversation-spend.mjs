/** @typedef {import('../ports/conversation-spend.d.mts').SpendAttempt} SpendAttempt */
/** @typedef {import('../ports/conversation-spend.d.mts').ConversationLedger} ConversationLedger */
/** @typedef {import('../ports/conversation-spend.d.mts').SpendRefusal} SpendRefusal */

/** @param {SpendRefusal['reason']} reason @returns {SpendRefusal} */
const refused = reason => ({ status: 'refused', reason });

/** @param {number} units */
const valid = units => Number.isSafeInteger(units) && units >= 0;

/** Copy only billing metadata before calling asynchronous host code. @param {SpendAttempt} attempt */
function snapshot(attempt) {
  const { accountId, conversationId, deliveryId, attemptId, retryOf, kind, routeId, modelId, priceVersion, requestId, maxUnits } = attempt ?? {};
  const ids = [accountId, conversationId, deliveryId, attemptId, routeId, modelId, priceVersion, requestId];
  if (retryOf !== undefined) ids.push(retryOf);
  if (ids.some(id => typeof id !== 'string' || !id.trim()) || retryOf === attemptId
      || !['answer', 'writer', 'tool', 'retrieval'].includes(kind) || !valid(maxUnits)) return null;
  return Object.freeze({ accountId, conversationId, deliveryId, attemptId, ...(retryOf === undefined ? {} : { retryOf }),
    kind, routeId, modelId, priceVersion, requestId, maxUnits });
}

/**
 * @param {ConversationLedger} ledger
 * @param {SpendAttempt} attempt
 * @param {import('../ports/conversation-spend.d.mts').SpendEvent} event
 */
async function transition(ledger, attempt, event) {
  try {
    const decision = await ledger.apply(attempt, event);
    switch (decision) {
      case 'accepted': return null;
      case 'duplicate': case 'limit_exceeded': case 'scope_mismatch': case 'quote_changed': case 'conflict':
        return refused(decision);
    }
  } catch { /* A lost acknowledgement may have committed. Never dispatch on uncertainty. */ }
  return refused('ledger_unavailable');
}

/**
 * @param {ConversationLedger} ledger
 * @param {SpendAttempt} attempt
 * @returns {Promise<import('../ports/conversation-spend.d.mts').SpendReservation | SpendRefusal>}
 */
export async function reserveConversationSpend(ledger, attempt) {
  const quote = snapshot(attempt);
  if (!quote) return refused('invalid_attempt');
  const denied = await transition(ledger, quote, { type: 'reserve' });
  if (denied) return denied;
  return {
    status: 'reserved',
    async dispatch(send) {
      const refusal = await transition(ledger, quote, { type: 'dispatch' });
      if (refusal) return refusal;
      try {
        return { status: 'dispatched', value: await send(quote) };
      } catch {
        return { status: 'uncertain', reason: 'send_failed' };
      }
    },
    async cancel() {
      return await transition(ledger, quote, { type: 'cancel' }) ?? { status: 'cancelled' };
    },
  };
}

/**
 * @param {ConversationLedger} ledger
 * @param {SpendAttempt} attempt
 * @param {import('../ports/conversation-spend.d.mts').SpendUsage} usage
 * @returns {Promise<import('../ports/conversation-spend.d.mts').SpendSettlement>}
 */
export async function settleConversationSpend(ledger, attempt, usage) {
  const quote = snapshot(attempt);
  if (!quote) return refused('invalid_attempt');
  const status = usage?.status;
  if (status !== 'missing' && status !== 'estimated' && status !== 'measured') return refused('invalid_usage');
  /** @type {import('../ports/conversation-spend.d.mts').SpendUsage} */
  const report = status === 'missing' ? { status } : { status, units: usage.units };
  if (report.status !== 'missing' && !valid(report.units)) return refused('invalid_usage');
  if (report.status === 'measured' && report.units > quote.maxUnits) return refused('above_reservation');
  const denied = await transition(ledger, quote, { type: 'report', usage: report });
  if (denied) return denied;
  return status === 'measured' ? { status: 'settled' } : { status: 'held', reason: status };
}
