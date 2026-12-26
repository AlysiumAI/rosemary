import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { reserveConversationSpend, settleConversationSpend } from '@alysium/rosemary/core';
import { openLedger } from '../examples/spending/ledger.mjs';

const quote = /** @type {const} */ ({
  accountId: 'shop', conversationId: 'sale', deliveryId: 'turn-1', attemptId: 'send-1',
  kind: 'answer', routeId: 'local', modelId: 'small', priceVersion: 'v1', requestId: 'digest-1', maxUnits: 60,
});

/** @param {import('node:test').TestContext} t */
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'rosemary-spend-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, ledger: openLedger(dir) };
}

test('a 60-unit hold competes with the writer until settlement at 35 leaves 65', async t => {
  const { ledger } = await fixture(t);
  const writer = { ...quote, deliveryId: 'write', attemptId: 'w1', kind: /** @type {const} */ ('writer') };
  const hold = await reserveConversationSpend(ledger, quote);
  assert.equal(hold.status, 'reserved');
  assert.deepEqual(await reserveConversationSpend(ledger, writer), { status: 'refused', reason: 'limit_exceeded' });
  assert.deepEqual(await hold.dispatch(() => 42), { status: 'dispatched', value: 42 });
  assert.deepEqual(await settleConversationSpend(ledger, quote, { status: 'measured', units: 35 }), { status: 'settled' });
  assert.equal((await reserveConversationSpend(ledger, { ...writer, maxUnits: 66 })).status, 'refused');
  assert.equal((await reserveConversationSpend(ledger, { ...writer, maxUnits: 65 })).status, 'reserved');
  assert.deepEqual(await ledger.balance(), { settled: 35, outstanding: 65, available: 0 });
});

test('a stale tariff or model cannot authorize dispatch, and only unsent holds can be cancelled', async t => {
  const { dir } = await fixture(t);
  const current = { routeId: 'local', modelId: 'small', priceVersion: 'v1' };
  const ledger = openLedger(dir, () => current);
  const hold = await reserveConversationSpend(ledger, quote);
  assert.equal(hold.status, 'reserved');
  for (const key of /** @type {const} */ (['priceVersion', 'modelId', 'routeId'])) {
    const before = current[key];
    current[key] = 'changed';
    assert.deepEqual(await hold.dispatch(() => assert.fail()), { status: 'refused', reason: 'quote_changed' });
    current[key] = before;
  }
  assert.deepEqual(await hold.cancel(), { status: 'cancelled' });
  assert.equal((await hold.dispatch(() => assert.fail())).status, 'refused');
  assert.equal((await ledger.balance()).available, 100);
});

test('concurrent duplicate dispatches and settlements have one winner, even after reopen', async t => {
  const { ledger, dir } = await fixture(t);
  const other = openLedger(dir);
  const reservations = await Promise.all([reserveConversationSpend(ledger, quote),
    reserveConversationSpend(other, { ...quote, attemptId: 'redelivery' })]);
  const hold = reservations.find(r => r.status === 'reserved');
  assert.ok(hold);
  assert.equal(reservations.filter(r => r.status === 'refused' && r.reason === 'duplicate').length, 1);
  let sends = 0;
  const send = () => hold.dispatch(attempt => { sends++; return attempt; });
  const results = await Promise.all([send(), send()]);
  assert.equal(sends, 1);
  const sent = results.find(r => r.status === 'dispatched');
  assert.ok(sent);
  assert.equal((await hold.cancel()).status, 'refused');
  assert.equal((await reserveConversationSpend(other, { ...sent.value, deliveryId: 'different' })).status, 'refused');
  const settle = () => settleConversationSpend(openLedger(dir), sent.value, { status: 'measured', units: 35 });
  const receipts = await Promise.all([settle(), settle()]);
  assert.deepEqual(receipts.map(r => r.status).sort(), ['refused', 'settled']);
  assert.deepEqual(await settleConversationSpend(other, sent.value, { status: 'measured', units: 0 }),
    { status: 'refused', reason: 'conflict' });
  assert.deepEqual(await ledger.balance(), { settled: 35, outstanding: 0, available: 65 });
});

test('partial streaming, disconnect and uncertain retries keep full holds until measured reconciliation', async t => {
  const { ledger, dir } = await fixture(t);
  const hold = await reserveConversationSpend(ledger, quote);
  assert.equal(hold.status, 'reserved');
  /** @type {string[]} */
  const chunks = [];
  async function* stream() {
    yield 'partial';
    throw new Error('private data');
  }
  const lost = await hold.dispatch(async () => {
    for await (const chunk of stream()) chunks.push(chunk);
  });
  assert.deepEqual(chunks, ['partial']);
  assert.deepEqual(lost, { status: 'uncertain', reason: 'send_failed' });
  const restarted = openLedger(dir);
  assert.deepEqual(await settleConversationSpend(restarted, quote, { status: 'estimated', units: 0 }),
    { status: 'held', reason: 'estimated' });
  assert.deepEqual(await settleConversationSpend(restarted, quote, { status: 'missing' }),
    { status: 'held', reason: 'missing' });
  const retry = { ...quote, attemptId: 'retry', retryOf: quote.attemptId };
  assert.deepEqual(await reserveConversationSpend(restarted, retry), { status: 'refused', reason: 'limit_exceeded' });
  assert.equal((await restarted.balance()).outstanding, 60);
  const next = { ...retry, maxUnits: 40, requestId: 'digest-2' };
  const retryHold = await reserveConversationSpend(restarted, next);
  assert.equal(retryHold.status, 'reserved');
  assert.equal((await retryHold.dispatch(() => 'ok')).status, 'dispatched');
  assert.equal((await restarted.balance()).available, 0);
  assert.equal((await settleConversationSpend(restarted, next, { status: 'measured', units: 0 })).status, 'settled');
  assert.deepEqual(await ledger.balance(), { settled: 0, outstanding: 60, available: 40 });
  assert.equal((await settleConversationSpend(restarted, quote, { status: 'measured', units: 35 })).status, 'settled');
  assert.equal((await ledger.balance()).available, 65);
});

test('reject invalid amounts, foreign scopes, altered quotes and unknown ledger decisions without revealing content', async t => {
  const { ledger } = await fixture(t);
  for (const maxUnits of [-1, 0.1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.deepEqual(await reserveConversationSpend(ledger, { ...quote, maxUnits }),
      { status: 'refused', reason: 'invalid_attempt' });
  }
  for (const change of [{ accountId: 'other' }, { conversationId: 'other' }]) {
    assert.deepEqual(await reserveConversationSpend(ledger, { ...quote, ...change }),
      { status: 'refused', reason: 'scope_mismatch' });
  }
  for (const apply of [() => { throw new Error('private'); }, () => /** @type {never} */ ('private')]) {
    assert.deepEqual(await reserveConversationSpend({ apply }, quote), { status: 'refused', reason: 'ledger_unavailable' });
  }
  const request = { ...quote, transcript: 'private' };
  const pending = reserveConversationSpend(ledger, request);
  Object.assign(request, { maxUnits: 0 });
  const hold = await pending;
  assert.equal(hold.status, 'reserved');
  assert.equal((await settleConversationSpend(ledger, quote, { status: 'measured', units: 0 })).status, 'refused');
  assert.deepEqual(await hold.dispatch(attempt => attempt), { status: 'dispatched', value: quote });
  for (const change of [{ modelId: 'other' }, { priceVersion: 'v2' }, { requestId: 'other' }, { maxUnits: 70 }]) {
    assert.equal((await settleConversationSpend(ledger, { ...quote, ...change }, { status: 'measured', units: 0 })).status, 'refused');
  }
  for (const units of [-1, 0.5, NaN, 61]) {
    assert.equal((await settleConversationSpend(ledger, quote, { status: 'measured', units })).status, 'refused');
  }
  assert.equal((await ledger.balance()).outstanding, 60);
});

test('independent SDK workers share the limit, retain a crashed dispatch and preserve the last checkpoint', () => {
  const demo = fileURLToPath(new URL('../examples/spending/run.mjs', import.meta.url));
  const report = JSON.parse(execFileSync(process.execPath, [demo], { encoding: 'utf8' }));
  assert.deepEqual(report, {
    contenders: 2, admitted: 1, heldAfterCrash: 60, availableAfterSettlement: 65,
    writerRefusal: 'admission_refused', checkpoint: 1, settled: 75, outstanding: 0, available: 25,
  });
});

test('lost dispatch acknowledgement never calls send and timeout cannot release a dispatched hold', async t => {
  const { ledger, dir } = await fixture(t);
  const hold = await reserveConversationSpend({
    async apply(attempt, event) {
      const result = await ledger.apply(attempt, event);
      if (event.type === 'dispatch') throw new Error('acknowledgement lost');
      return result;
    },
  }, quote);
  assert.equal(hold.status, 'reserved');
  let sends = 0;
  assert.deepEqual(await hold.dispatch(() => sends++), { status: 'refused', reason: 'ledger_unavailable' });
  assert.equal(sends, 0);
  assert.equal((await hold.cancel()).status, 'refused');
  assert.deepEqual(await openLedger(dir).pending(), [quote]);

  const attempt = { ...quote, deliveryId: 'next', attemptId: 'next-1', maxUnits: 40 };
  const next = await reserveConversationSpend(ledger, attempt);
  assert.equal(next.status, 'reserved');
  const result = await next.dispatch(() => Promise.reject(new Error('timeout')));
  assert.equal(result.status, 'uncertain');
  assert.equal((await openLedger(dir).balance()).outstanding, 100);
  assert.deepEqual(await settleConversationSpend(ledger, quote, { status: 'measured', units: 0 }), { status: 'settled' });
  assert.equal((await ledger.balance()).outstanding, 40);
});

test('after a price change the old receipt still settles and a fallback needs its own quote', async t => {
  const { dir } = await fixture(t);
  const old = openLedger(dir);
  const hold = await reserveConversationSpend(old, quote);
  assert.equal(hold.status, 'reserved');
  assert.equal((await hold.dispatch(() => 503)).status, 'dispatched');
  const route = { routeId: 'local', modelId: 'large', priceVersion: 'v2' };
  const current = openLedger(dir, () => route);
  const retry = { ...quote, retryOf: quote.attemptId, attemptId: 'fallback', requestId: 'different' };
  assert.deepEqual(await reserveConversationSpend(current, retry), { status: 'refused', reason: 'quote_changed' });
  assert.deepEqual(await reserveConversationSpend(current, { ...retry, ...route, maxUnits: 65 }),
    { status: 'refused', reason: 'limit_exceeded' });
  assert.equal((await settleConversationSpend(current, quote, { status: 'measured', units: 35 })).status, 'settled');
  const fallback = await reserveConversationSpend(current, { ...retry, ...route, maxUnits: 65 });
  assert.equal(fallback.status, 'reserved');
  assert.equal((await fallback.dispatch(() => 200)).status, 'dispatched');
  assert.deepEqual(await current.balance(), { settled: 35, outstanding: 65, available: 0 });
});

test('a lost reserve acknowledgement can be cancelled by exact identity only while unsent', async t => {
  const { ledger, dir } = await fixture(t);
  const result = await reserveConversationSpend({
    async apply(attempt, event) {
      await ledger.apply(attempt, event);
      throw new Error('no acknowledgement');
    },
  }, quote);
  assert.deepEqual(result, { status: 'refused', reason: 'ledger_unavailable' });
  const restarted = openLedger(dir);
  assert.equal((await restarted.balance()).outstanding, 60);
  assert.deepEqual(await reserveConversationSpend(restarted, quote), { status: 'refused', reason: 'duplicate' });
  assert.equal(await restarted.apply({ ...quote, requestId: 'wrong' }, { type: 'cancel' }), 'conflict');
  assert.equal(await restarted.apply(quote, { type: 'cancel' }), 'accepted');
  assert.equal((await restarted.balance()).available, 100);
  assert.equal(await restarted.apply(quote, { type: 'dispatch' }), 'conflict');
  assert.equal((await reserveConversationSpend(restarted, quote)).status, 'refused');
  const next = await reserveConversationSpend(restarted, { ...quote, attemptId: 'new', retryOf: quote.attemptId });
  assert.equal(next.status, 'reserved');
  assert.equal((await next.dispatch(() => 1)).status, 'dispatched');
  assert.equal((await restarted.balance()).outstanding, 60);
});
