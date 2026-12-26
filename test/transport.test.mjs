import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createChatMemory, createModelFacts } from '@alysium/rosemary';
import { dispatchMemoryRequest, settleConversationSpend } from '@alysium/rosemary/core';
import { openLedger } from '../examples/spending/ledger.mjs';

const route = /** @type {const} */ ({
  routeId: 'local', modelId: 'small', version: '1', priceVersion: 'v1',
  contextWindowTokens: 200_000, priceStep: { state: 'threshold', threshold: 100_001 },
});

/** @param {import('@alysium/rosemary/core').MemoryWireRequest} wire @returns {import('@alysium/rosemary/core').MemoryVerification} */
function verify({ requestId, url, init }) {
  const { model, maxOutputTokens } = JSON.parse(init.body);
  return { requestId, route: { ...route, modelId: model }, maxOutputTokens,
    singleAttempt: url === 'https://local.invalid/', maxUnits: 60,
    count: { kind: 'upper_bound', uncachedTokens: Buffer.byteLength(init.body) - 15,
      cacheReadTokens: 10, cacheWriteTokens: 5 } };
}

/** @param {number} size */
function request(size) {
  const render = (padding = '') => JSON.stringify({ model: 'small', maxOutputTokens: 100, system: 'Confirm', padding });
  return { url: 'https://local.invalid/', init: { method: 'POST', body: render('7'.repeat(size - render().length)) },
    policy: { route, baseTierOnly: true }, verify };
}

test('count the whole posted body, including cache reads and writes, at the inclusive tier and caller cap', async () => {
  /** @type {number[]} */
  const sends = [];
  for (const size of [99_999, 100_000, 100_001]) {
    const attempt = request(size);
    for (const policy of [attempt.policy, { route, maxInputTokens: 99_999 }]) {
      const result = await dispatchMemoryRequest({ ...attempt, policy }, (url, init) => sends.push(init.body.length));
      if (result.status === 'dispatched') assert.equal(result.verifiedInputTokens, size);
      else assert.deepEqual(result, { status: 'refused', reason: 'input_overflow' });
    }
  }
  assert.deepEqual(sends, [99_999, 99_999, 100_000]);
});

const attempt = /** @type {const} */ ({ accountId: 'shop', conversationId: 'sale',
  deliveryId: 'one', attemptId: 'a', kind: 'answer' });

test('spending alone reserves one parallel attempt, binds its quote and holds failures until measured once', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'transport-'));
  t.after(() => rm(dir, { recursive: true }));
  const ledger = openLedger(dir);
  let sends = 0;
  const results = await Promise.all(['one', 'two'].map(id =>
    dispatchMemoryRequest({ ...request(100_001), policy: { route },
      spend: { ledger, attempt: { ...attempt, deliveryId: id, attemptId: id } } }, () => {
      sends++;
      throw Error('unknown bill');
    })));
  assert.equal(sends, 1);
  assert.ok(results.some(r => r.status === 'refused' && r.reason === 'limit_exceeded'));
  const sent = results.find(r => r.status === 'uncertain');
  assert.ok(sent?.attempt);
  const quote = sent.attempt;
  assert.match(quote.requestId, /^[a-f0-9]{64}$/);
  assert.deepEqual(await ledger.pending(), [quote]);
  assert.equal((await settleConversationSpend(ledger, quote, { status: 'missing' })).status, 'held');
  const replay = await dispatchMemoryRequest({ ...request(100), spend: {
    ledger, attempt: { ...quote, attemptId: 'duplicate' },
  } }, () => sends++);
  assert.deepEqual(replay, { status: 'refused', reason: 'duplicate' });
  const bill = /** @type {const} */ ({ status: 'measured', units: 0 });
  assert.equal((await settleConversationSpend(ledger, quote, bill)).status, 'settled');
  assert.deepEqual(await settleConversationSpend(ledger, quote, bill), { status: 'refused', reason: 'duplicate' });
  assert.equal(sends, 1);
});

test('never send on stale evidence, opaque routing, malformed counts, missing bounds or cancellation', async () => {
  const base = request(400);
  const controller = new AbortController();
  controller.abort();
  let sends = 0;
  /** @type {import('@alysium/rosemary/core').MemoryTransport[]} */
  const bad = [
    { ...base, url: 'https://hidden.invalid/' },
    { ...base, init: { ...base.init, signal: controller.signal } },
    { ...base, init: { ...base.init, body: base.init.body.replace('small', 'other') } },
    { ...base, verify: () => null },
    { ...base, verify: () => { throw Error(); } },
    { ...base, verify: wire => ({ ...verify(wire), requestId: 'old' }) },
    { ...base, verify: wire => ({ ...verify(wire), route: { ...route, priceVersion: 'expired' } }) },
    { ...base, verify: wire => ({ ...verify(wire), route: { ...route, version: '2' } }) },
    { ...base, verify: wire => ({ ...verify(wire), maxOutputTokens: 199_601 }) },
    { ...base, verify: wire => ({ ...verify(wire), maxOutputTokens: NaN }) },
    { ...base, verify: wire => ({ ...verify(wire), count: { ...verify(wire).count, cacheReadTokens: -1 } }) },
    { ...base, verify: wire => ({ ...verify(wire), count: { ...verify(wire).count,
      // @ts-expect-error Estimates must also fail at runtime.
      kind: 'estimated' } }) },
    // @ts-expect-error Missing verification in a JavaScript host.
    { ...base, verify: undefined },
    { ...base, verify: wire => ({ ...verify(wire), maxUnits: undefined }),
      spend: { attempt, ledger: { apply: () => 'accepted' } } },
  ];
  for (const options of bad) {
    assert.equal((await dispatchMemoryRequest(options, () => sends++)).status, 'refused');
  }
  assert.equal(sends, 0);
});

test('changing the original body and model header during reservation cannot change the verified POST', async () => {
  const base = request(400);
  const init = { ...base.init, headers: { model: 'small' } };
  const result = await dispatchMemoryRequest({ ...base, init, spend: { attempt, ledger: {
    apply() { init.headers.model = 'other'; init.body = 'changed'; return 'accepted'; },
  } } }, (url, sent) => sent);
  assert.equal(result.status, 'dispatched');
  assert.ok(Object.isFrozen(result.value) && Object.isFrozen(result.value.headers));
  assert.equal(result.value.body, base.init.body);
  assert.equal(result.value.headers.model, 'small');
  assert.equal(result.value.redirect, 'error');
});

test('cancellation and changed pricing while waiting for the ledger cannot send or strand an unused hold', async () => {
  for (const when of ['reserve', 'dispatch', 'price']) {
    const control = new AbortController();
    const base = request(400);
    let priceVersion = 'v1', sends = 0;
    /** @type {string[]} */
    const events = [];
    const result = await dispatchMemoryRequest({ ...base, init: { ...base.init, signal: control.signal },
      verify: wire => ({ ...verify(wire), route: { ...route, priceVersion } }),
      spend: { attempt, ledger: { apply(quote, event) {
        events.push(event.type === 'report' ? JSON.stringify(event.usage) : event.type);
        if (when === event.type) control.abort();
        if (when === 'price' && event.type === 'dispatch') priceVersion = 'v2';
        return 'accepted';
      } } },
    }, () => sends++);
    assert.equal(sends, 0);
    assert.equal(result.status, 'refused');
    assert.equal(result.reason, when === 'price' ? 'quote_changed' : 'cancelled');
    assert.deepEqual(events, when === 'reserve' ? ['reserve', 'cancel']
      : ['reserve', 'dispatch', '{"status":"measured","units":0}']);
  }
});

test('an inspector cannot remove a selected ledger while verifying', async () => {
  let sends = 0;
  /** @type {import('@alysium/rosemary/core').MemoryTransport} */
  const options = { ...request(400), spend: { attempt, ledger: { apply: () => 'limit_exceeded' } },
    verify(wire) {
      Reflect.deleteProperty(options, 'spend');
      return verify(wire);
    } };
  assert.deepEqual(await dispatchMemoryRequest(options, () => sends++), { status: 'refused', reason: 'limit_exceeded' });
  assert.equal(sends, 0);
});

test('fallback needs new route facts, a fresh payload count and its own reservation after an uncertain primary', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'fallback-'));
  t.after(() => rm(dir, { recursive: true }));
  const backup = { ...route, routeId: 'backup', priceVersion: 'v2', modelId: 'other' };
  /** @type {import('@alysium/rosemary').MemoryInputRoute} */
  let current = route;
  const ledger = openLedger(dir, () => current);
  const primary = await dispatchMemoryRequest({ ...request(300), spend: { ledger, attempt } }, () => { throw Error(); });
  assert.equal(primary.status, 'uncertain');
  current = backup;
  const retry = { ...attempt, attemptId: 'b', retryOf: 'a' };
  let sends = 0;
  /** @type {import('@alysium/rosemary/core').MemoryTransport} */
  const next = { ...request(300), url: 'https://backup.invalid/', policy: { route: backup, maxInputTokens: 300 },
    init: { method: 'POST', body: request(300).init.body.replace('small', 'other') },
    spend: { ledger, attempt: retry },
    verify(wire) {
      const original = verify(wire);
      return { ...original, singleAttempt: wire.url === 'https://backup.invalid/', maxUnits: 40,
        route: { ...backup, modelId: original.route.modelId } };
    } };
  const post = () => ++sends;
  assert.deepEqual(await dispatchMemoryRequest({ ...next, policy: { route } }, post),
    { status: 'refused', reason: 'route_unavailable' });
  assert.deepEqual(await dispatchMemoryRequest({ ...next, init: { ...next.init, body: next.init.body + ' ' } }, post),
    { status: 'refused', reason: 'input_overflow' });
  const result = await dispatchMemoryRequest(next, post);
  assert.equal(result.status, 'dispatched');
  assert.equal(sends, 1);
  assert.notEqual(result.attempt?.requestId, primary.attempt?.requestId);
  assert.equal((await ledger.balance()).outstanding, 100);
});

test('re-render after trimming, then enforce the tighter instance cap after provider additions', async () => {
  const models = createModelFacts({ gateway: false, models: { small: { contextWindowTokens: 200_000 } } });
  const memory = createChatMemory({ model: 'small', models, maxInputTokens: 200, compaction: false, search: false });
  const turn = await memory.prepareTurn({ conversationId: 'coach',
    history: [{ role: 'user', content: 'x'.repeat(800) }, { role: 'assistant', content: 'OK' }],
    message: { role: 'user', content: 'Continue' },
    economics: { route, baseTierOnly: true, countInput({ messages }) {
      return { kind: 'exact', uncachedTokens: Buffer.byteLength(JSON.stringify(messages)), cacheReadTokens: 0, cacheWriteTokens: 0 };
    } },
  });
  assert.equal(turn.status, 'ready');
  assert.equal(turn.inputPlan?.omitted.historyMessages, 2);
  const options = { ...request(300), inputPlan: turn.inputPlan };
  const body = JSON.stringify({ model: 'small', maxOutputTokens: 100, messages: turn.messages });
  const sent = await dispatchMemoryRequest({ ...options, init: { method: 'POST', body } }, (_, wire) => wire.body);
  assert.equal(sent.status, 'dispatched');
  assert.equal(sent.value, body);
  assert.equal(sent.verifiedInputTokens, body.length);
  assert.notEqual(sent.verifiedInputTokens, turn.inputPlan?.verifiedInputTokens);
  const larger = JSON.stringify({ ...JSON.parse(body), system: 'host policy '.repeat(20) });
  const refused = await dispatchMemoryRequest({ ...options, init: { method: 'POST', body: larger } }, () => assert.fail());
  assert.deepEqual(refused, { status: 'refused', reason: 'input_overflow' });
});

test('a cached count cannot authorize a same-length edit, different header or changed route', async () => {
  const base = request(200);
  /** @type {import('@alysium/rosemary/core').MemoryVerification | undefined} */
  let saved;
  const first = await dispatchMemoryRequest({ ...base, verify: wire => saved = verify(wire) }, () => true);
  assert.equal(first.status, 'dispatched');
  for (const init of [{ ...base.init, body: base.init.body.replace('7', '8') },
    { ...base.init, headers: { 'cache-mode': 'write' } }]) {
    assert.deepEqual(await dispatchMemoryRequest({ ...base, init, verify: () => saved ?? null }, () => assert.fail()),
      { status: 'refused', reason: 'unverifiable_request' });
  }
  const fallback = { ...route, routeId: 'other' };
  assert.deepEqual(await dispatchMemoryRequest({ ...base, policy: { route: fallback },
    verify: () => saved ? { ...saved, route: fallback } : null }, () => assert.fail()),
  { status: 'refused', reason: 'unverifiable_request' });
});

test('aborting after stream headers leaves the full amount held without a terminal receipt', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'partial-'));
  t.after(() => rm(dir, { recursive: true }));
  const ledger = openLedger(dir);
  const base = request(300);
  const control = new AbortController();
  const sent = await dispatchMemoryRequest({ ...base, init: { ...base.init, signal: control.signal },
    spend: { ledger, attempt } }, (_, wire) => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('partial'));
      wire.signal?.addEventListener('abort', () => controller.error(Error('cancelled')));
    },
  })));
  assert.equal(sent.status, 'dispatched');
  assert.ok(sent.attempt);
  const reader = sent.value.body?.getReader();
  assert.ok(reader);
  assert.equal((await reader.read()).done, false);
  control.abort();
  await assert.rejects(reader.read(), /cancelled/);
  assert.equal((await settleConversationSpend(ledger, sent.attempt, { status: 'estimated', units: 0 })).status, 'held');
  assert.deepEqual(await ledger.balance(), { settled: 0, outstanding: 60, available: 40 });
});

test('a provider raising output cannot spend the smaller model window twice', async () => {
  const models = createModelFacts({ gateway: false, models: { small: { contextWindowTokens: 500 } } });
  const memory = createChatMemory({ model: 'small', models, maxOutputTokens: 50, compaction: false, search: false });
  const turn = await memory.prepareTurn({ conversationId: 'shop', history: [], message: { role: 'user', content: 'Draft' },
    economics: { route, baseTierOnly: true, countInput: () => ({
      kind: 'exact', uncachedTokens: 401, cacheReadTokens: 0, cacheWriteTokens: 0,
    }) },
  });
  assert.equal(turn.status, 'ready');
  assert.equal(turn.inputPlan?.maxInputTokens, 450);
  const sent = await dispatchMemoryRequest({ ...request(401), inputPlan: turn.inputPlan }, () => true);
  assert.deepEqual(sent, { status: 'refused', reason: 'input_overflow' });
});
