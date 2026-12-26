import { access, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

/** @typedef {import('@alysium/rosemary/core').SpendAttempt} SpendAttempt */
/** @typedef {import('@alysium/rosemary/core').SpendUsage} SpendUsage */
/** @typedef {{ quote: SpendAttempt, state: 'reserved' | 'dispatched' | 'cancelled', usage?: SpendUsage }} Row */

/** @param {Row[]} rows */
function balance(rows) {
  let settled = 0, outstanding = 0;
  for (const { state, usage, quote } of rows) {
    if (state === 'cancelled') continue;
    if (usage?.status === 'measured') settled += usage.units;
    else outstanding += quote.maxUnits;
  }
  return { settled, outstanding, available: 100 - settled - outstanding };
}

/**
 * One private directory for one synthetic shop conversation. All workers use this trusted policy.
 * @param {Row[]} rows
 * @param {SpendAttempt} quote
 * @param {import('@alysium/rosemary/core').SpendEvent} event
 * @returns {import('@alysium/rosemary/core').SpendDecision}
 */
function change(rows, quote, event) {
  if (quote.accountId !== 'shop' || quote.conversationId !== 'sale') return 'scope_mismatch';
  const row = rows.find(r => r.quote.attemptId === quote.attemptId);
  if (event.type === 'reserve') {
    if (row) return 'duplicate';
    const previous = [...rows].reverse().find(r => r.quote.deliveryId === quote.deliveryId);
    if (previous?.quote.attemptId !== quote.retryOf || previous?.state === 'reserved') return 'duplicate';
    if (quote.maxUnits > balance(rows).available) return 'limit_exceeded';
    rows.push({ quote, state: 'reserved' });
    return 'accepted';
  }
  if (!row || !isDeepStrictEqual(row.quote, quote)) return 'conflict';
  if (event.type === 'report') {
    if (row.state !== 'dispatched') return 'conflict';
    if (row.usage?.status === 'measured') return isDeepStrictEqual(row.usage, event.usage) ? 'duplicate' : 'conflict';
    row.usage = event.usage;
    return 'accepted';
  }
  if (row.state !== 'reserved') return 'conflict';
  row.state = event.type === 'dispatch' ? 'dispatched' : 'cancelled';
  return 'accepted';
}

/**
 * shortcut: tiny local demo. Use a transactional database for a production ledger.
 * @param {string} dir
 * @param {(quote: SpendAttempt) => Pick<SpendAttempt, "routeId" | "modelId" | "priceVersion">} [policy]
 */
export function openLedger(dir, policy = () => ({ routeId: 'local', modelId: 'small', priceVersion: 'v1' })) {
  async function read() {
    const version = (await readdir(dir)).filter(name => /^\d+$/.test(name)).length;
    /** @type {Row[]} */
    const rows = version ? JSON.parse(await readFile(join(dir, String(version), 'rows.json'), 'utf8')) : [];
    return { version, rows };
  }
  /** @type {import('@alysium/rosemary/core').ConversationLedger['apply']} */
  async function apply(quote, event) {
    for (;;) {
      const { version, rows } = await read();
      if (event.type === 'reserve' || event.type === 'dispatch') {
        const { routeId, modelId, priceVersion } = policy(quote);
        if (quote.routeId !== routeId || quote.modelId !== modelId || quote.priceVersion !== priceVersion) return 'quote_changed';
      }
      const decision = change(rows, quote, event);
      if (decision !== 'accepted') return decision;
      // Publish one complete, flushed snapshot without overwriting a concurrent commit.
      const temp = await mkdtemp(join(dir, 'pending-'));
      const next = join(dir, String(version + 1));
      await writeFile(join(temp, 'rows.json'), JSON.stringify(rows), { flag: 'wx', flush: true });
      try {
        // A directory rename cannot replace another worker's nonempty directory.
        await rename(temp, next);
        return 'accepted';
      } catch {
        await rm(temp, { recursive: true });
        await access(join(next, 'rows.json')); // Retry only if a competitor published this version.
      }
    }
  }
  return {
    apply, balance: async () => balance((await read()).rows),
    pending: async () => (await read()).rows.filter(r => r.state === 'dispatched' && r.usage?.status !== 'measured').map(r => r.quote),
  };
}
