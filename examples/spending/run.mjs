import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createChatMemory, createModelFacts } from '@alysium/rosemary';
import { reserveConversationSpend, settleConversationSpend } from '@alysium/rosemary/core';
import { openLedger } from './ledger.mjs';

const model = 'anthropic/claude-haiku-5.5';
const conversationId = 'sale';
const settings = { model, models: createModelFacts({ refreshMs: false }), search: /** @type {const} */ (false), maxMessages: 0 };
const route = { routeId: 'local', modelId: model, priceVersion: 'v1' };
const message = { role: /** @type {const} */ ('user'), content: 'Always use blue paper.' };
const history = [message];
// Synthetic flat fees per operation. Each model component can be charged at most once.
const fees = { input: 10, cacheRead: 5, cacheWrite: 5, output: 20, reasoning: 20 };
const maximum = Object.values(fees).reduce((a, b) => a + b);
const prices = { answer: maximum, writer: maximum, tool: 2, retrieval: 3 };
const measured = fees.input + fees.cacheWrite + fees.output; // Scripted receipt, no cache read or reasoning.

/** @param {keyof typeof prices} kind @param {string} deliveryId @param {string} body */
function quote(kind, deliveryId, body) {
  return {
    ...route, accountId: 'shop', conversationId, kind, deliveryId, attemptId: deliveryId + '-1',
    requestId: createHash('sha256').update(body).digest('hex'), maxUnits: prices[kind],
  };
}

/** @param {ReturnType<typeof openLedger>} ledger @param {import('@alysium/rosemary/core').SpendAttempt} attempt @param {number} units */
async function settle(ledger, attempt, units) {
  assert.equal((await settleConversationSpend(ledger, attempt, { status: 'measured', units })).status, 'settled');
}

/** @param {string} dir @param {boolean} writer */
async function compete(dir, writer) {
  const ledger = openLedger(dir, () => route);
  let denied = false;
  /** @param {'answer' | 'writer'} kind @param {string} body */
  async function attempt(kind, body) {
    const hold = await reserveConversationSpend(ledger, quote(kind, kind, body));
    if (hold.status === 'refused') {
      assert.equal(hold.reason, 'limit_exceeded');
      denied = true;
      return;
    }
    await hold.dispatch(() => process.exit(17)); // Worker dies at send. No receipt reaches the host.
    assert.fail('expected a crash after authorization');
  }
  const memory = createChatMemory({
    ...settings, store: { get: async () => null, save: async () => false },
    async generate(request) {
      await attempt('writer', JSON.stringify(request));
      throw new Error('writer declined');
    },
  });
  if (writer) await memory.compact({ conversationId, history });
  else {
    const turn = await memory.prepareTurn({ conversationId, history: [], message });
    assert.equal(turn.status, 'ready');
    await attempt('answer', JSON.stringify({ model, messages: turn.messages }));
  }
  assert.ok(denied);
}

/** @param {string} dir */
async function run(dir) {
  const exits = await Promise.all(['answer', 'writer'].map(kind => new Promise((resolve, reject) => {
    spawn(process.execPath, [process.argv[1], '--worker', dir, kind], { stdio: 'inherit' })
      .on('error', reject).on('exit', resolve);
  })));
  assert.deepEqual(exits.sort(), [0, 17]);
  const ledger = openLedger(dir, () => route);
  const pending = await ledger.pending();
  assert.equal(pending.length, 1);
  const heldAfterCrash = (await ledger.balance()).outstanding;
  assert.deepEqual(await reserveConversationSpend(ledger, pending[0]), { status: 'refused', reason: 'duplicate' });
  await settle(ledger, pending[0], measured);
  const availableAfterSettlement = (await ledger.balance()).available;

  /** @type {Map<string, import('@alysium/rosemary').MemorySavedRecord>} */
  const records = new Map();
  let writes = 0;
  const memory = createChatMemory({
    ...settings,
    store: {
      get: async id => records.get(id) ?? null,
      save: async row => (records.get(row.conversationId)?.coveredThrough ?? 0) === row.expectedCoveredThrough
        && Boolean(records.set(row.conversationId, row)),
    },
    // Cheap early refusal. The definitive atomic check still happens on the rendered request.
    summaryCalls: { approve: async () => (await ledger.balance()).available >= prices.writer, report() {} },
    async generate(request) {
      const body = JSON.stringify(request);
      const attempt = quote('writer', 'checkpoint-1', body);
      const hold = await reserveConversationSpend(ledger, attempt);
      assert.equal(hold.status, 'reserved');
      const sent = await hold.dispatch(() => {
        writes++;
        const { text: quote } = JSON.parse(JSON.parse(body).prompt).units[0].source;
        return { finishReason: 'stop', text: JSON.stringify({ schemaVersion: 'continuity-record-v1',
          entries: [{ category: 'standing_instruction', citation: { sourceId: '1', speaker: 'visitor', quote,
            startByte: 0, endByte: Buffer.byteLength(quote) } }] }) };
      });
      assert.equal(sent.status, 'dispatched');
      await settle(ledger, attempt, measured);
      return sent.value;
    },
  });
  assert.equal((await memory.compact({ conversationId, history })).status, 'saved');
  const saved = records.get(conversationId);
  assert.ok(saved);
  const followup = { ...message, content: 'Print another copy.' };
  const turn = await memory.prepareTurn({ conversationId, history, message: followup });
  assert.equal(turn.status, 'ready');
  for (const kind of /** @type {const} */ (['tool', 'retrieval'])) {
    const attempt = quote(kind, 'turn-2-' + kind, JSON.stringify({ kind }));
    const hold = await reserveConversationSpend(ledger, attempt);
    assert.equal(hold.status, 'reserved');
    assert.equal((await hold.dispatch(() => 'ok')).status, 'dispatched');
    await settle(ledger, attempt, prices[kind]);
  }
  const declined = await memory.compact({ conversationId, history: [...history, followup] });
  assert.equal(declined.status, 'failed');
  assert.equal(declined.reason, 'admission_refused');
  assert.equal(writes, 1);
  assert.equal(records.get(conversationId), saved);
  console.log(JSON.stringify({ contenders: exits.length, admitted: pending.length, heldAfterCrash,
    availableAfterSettlement, writerRefusal: declined.reason, checkpoint: saved.coveredThrough, ...await ledger.balance() }));
}

if (process.argv[2] === '--worker') await compete(process.argv[3], process.argv[4] === 'writer');
else {
  const dir = await mkdtemp(join(tmpdir(), 'rosemary-shop-'));
  try { await run(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}
