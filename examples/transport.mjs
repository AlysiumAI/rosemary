// node examples/transport.mjs — two fictional chats and one local POST protocol.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createChatMemory, createModelFacts } from '@alysium/rosemary';
import { dispatchMemoryRequest, settleConversationSpend } from '@alysium/rosemary/core';
import { openLedger } from './spending/ledger.mjs';

const endpoint = 'https://shop.invalid/answer';
const route = /** @type {const} */ ({ routeId: 'local', version: '1', modelId: 'small', contextWindowTokens: 200_000,
  priceVersion: 'v1', priceStep: { state: 'threshold', threshold: 100_001 } });
const models = createModelFacts({ gateway: false, models: { small: { contextWindowTokens: 200_000 } } });
const settings = /** @type {const} */ ({ model: 'small', models, maxOutputTokens: 500, search: false, compaction: false });

// Only this fictional route charges one input token per POST body byte and at most one unit per 1,000 total tokens.
const count = /** @param {string} body */ body => ({
  kind: /** @type {const} */ ('exact'), uncachedTokens: Buffer.byteLength(body), cacheReadTokens: 0, cacheWriteTokens: 0,
});
/** @param {Pick<import('@alysium/rosemary/core').MemoryInputCandidate, 'instructions' | 'maxOutputTokens' | 'messages'>} turn */
function render({ instructions, messages, maxOutputTokens }) {
  return JSON.stringify({ model: settings.model, system: instructions, messages, maxOutputTokens });
}

/** @type {import('@alysium/rosemary/core').MemoryTransport['verify']} */
function verify({ requestId, url, init }) {
  if (url !== endpoint) return null;
  const { model, maxOutputTokens } = JSON.parse(init.body);
  const input = count(init.body);
  return { requestId, route: { ...route, modelId: model }, singleAttempt: true, maxOutputTokens, count: input,
    maxUnits: Math.ceil((input.uncachedTokens + maxOutputTokens) / 1000) };
}

/** @param {string} url @param {{ body: string }} init */
function sendOnce(url, init) {
  assert.equal(url, endpoint);
  return { input: Buffer.byteLength(init.body), receipt: Math.ceil((Buffer.byteLength(init.body) + 10) / 1000) };
}

const shop = createChatMemory(settings);
const economics = /** @satisfies {import('@alysium/rosemary').MemoryInputPolicy} */ ({
  route, maxInputTokens: 80_000, baseTierOnly: true, countInput: candidate => count(render(candidate)),
});
const sale = { conversationId: 'sale', instructions: 'Draft a reply. Never place orders.',
  history: [{ role: /** @type {const} */ ('user'), content: 'Old catalog ' + '8'.repeat(81_000) },
    { role: /** @type {const} */ ('assistant'), content: 'Received.' }],
  message: { role: /** @type {const} */ ('user'), content: 'Is the blue bag available?' } };
const plan = await shop.prepareTurn({ ...sale, economics });
assert.equal(plan.status, 'ready');
assert.equal(plan.inputPlan?.omitted.historyMessages, 2);
const init = { method: 'POST', body: render({ ...sale, messages: plan.messages, maxOutputTokens: settings.maxOutputTokens }) };
const dir = await mkdtemp(join(tmpdir(), 'shop-'));
try {
  const ledger = openLedger(dir);
  const result = await dispatchMemoryRequest({ url: endpoint, init, policy: economics, inputPlan: plan.inputPlan, verify,
    spend: { ledger, attempt: { accountId: 'shop', conversationId: 'sale', kind: 'answer', deliveryId: 'reply-1', attemptId: 'post-1' } },
  }, sendOnce);
  assert.equal(result.status, 'dispatched');
  assert.ok(result.attempt);
  const bill = await settleConversationSpend(ledger, result.attempt, { status: 'measured', units: result.value.receipt });
  assert.equal(bill.status, 'settled');
  console.log('Shop', result.verifiedInputTokens, 'verified input tokens', await ledger.balance());
} finally {
  await rm(dir, { recursive: true, force: true });
}

// The coach chooses no economic limits. Keep the ordinary host call and the full history that fits.
const coach = createChatMemory(settings);
const workout = { conversationId: 'practice', instructions: 'Adapt the warmup.',
  history: [{ role: /** @type {const} */ ('user'), content: 'Low impact only.' },
    { role: /** @type {const} */ ('assistant'), content: 'Try walking.' }],
  message: { role: /** @type {const} */ ('user'), content: 'What should I do today?' } };
const turn = await coach.prepareTurn(workout);
assert.equal(turn.status, 'ready');
assert.equal(turn.messages.length, 3);
const response = sendOnce(endpoint, { body: render({ ...workout, messages: turn.messages, maxOutputTokens: settings.maxOutputTokens }) });
console.log('Coach', turn.messages.length, 'messages', response.input, 'bytes');
