// node examples/anthropic/run.mjs — scripted direct Messages, real search and ledger, no network.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createChatMemory, createModelFacts } from '@alysium/rosemary';
import { answerWithSearch } from '@alysium/rosemary/anthropic';
import { openLedger } from '../spending/ledger.mjs';

const route = /** @type {const} */ ({ routeId: 'local', version: '1', modelId: 'small', contextWindowTokens: 200_000,
  priceVersion: 'v1', priceStep: { state: 'none_published' } });
const url = 'https://shop.invalid/v1/messages';
const conversationId = 'sale';
const maxOutputTokens = 256;
const source = { conversationId, messageId: '1', sequence: 1, revision: 'v1', speaker: /** @type {const} */ ('visitor'),
  text: 'Order 83 uses linen.', startByte: 0, endByte: 20 };
let searches = 0;
const memory = createChatMemory({ model: route.modelId, maxOutputTokens, models: createModelFacts({ gateway: false,
  models: { small: { contextWindowTokens: route.contextWindowTokens } } }), compaction: false,
  searchIndex: {
    async searchCandidates(request) {
      searches++;
      return request.conversationId === conversationId && request.query === 'Order 83' ? [source] : [];
    },
    async readSource(request) {
      return request.conversationId === conversationId && request.messageId === source.messageId ? source : null;
    },
  } });
const message = /** @type {const} */ ({ role: 'user', content: 'What fabric did I choose for order 83?' });

// This fictional route bills one unit per started thousand tokens, one token per request byte, no caches.
const units = (/** @type {number} */ tokens) => Math.ceil(tokens / 1000);
/** @type {import('@alysium/rosemary/core').MemoryTransport['verify']} */
function verify(wire) {
  const body = JSON.parse(wire.init.body);
  if (wire.url !== url || body.model !== route.modelId || body.max_tokens !== maxOutputTokens) return null;
  const input = Buffer.byteLength(wire.init.body);
  return { requestId: wire.requestId, route, singleAttempt: true, maxOutputTokens: body.max_tokens,
    count: { kind: 'exact', uncachedTokens: input, cacheReadTokens: 0, cacheWriteTokens: 0 },
    maxUnits: units(input + body.max_tokens) };
}

const dir = await mkdtemp(join(tmpdir(), 'search-answer-'));
try {
  const ledger = openLedger(dir);
  for (const scenario of ['ordinary', 'disabled', 'funded']) {
    const history = [{ role: /** @type {const} */ ('user'), content: source.text },
      { role: /** @type {const} */ ('assistant'), content: 'Recorded.' }];
    const turn = await memory.prepareTurn({ conversationId, history, message });
    assert.equal(turn.status, 'ready');
    searches = 0;
    let calls = 0;
    let unauthorized = 0;
    let approved = '';
    const result = await answerWithSearch({
      turn, url, maxOutputTokens, verify, policy: { route }, signal: AbortSignal.timeout(5000),
      spend: { ledger, accountId: 'shop', conversationId, deliveryId: scenario },
      authorizeContinuation: scenario === 'disabled' ? undefined : (wire, quote) => {
        if (quote.maxUnits === undefined || quote.maxUnits > 5 || JSON.parse(wire.init.body).tool_choice.type !== 'none') return false;
        approved = wire.init.body;
        return true;
      },
      async sendOnce(endpoint, init) {
        calls++;
        if (calls > 2 && init.body !== approved) unauthorized++;
        const search = calls === 1;
        const blank = calls === 2 && scenario !== 'ordinary';
        const content = search ? [{ type: 'tool_use', id: 's1', name: 'search_conversation', input: { query: 'Order 83' } }]
          : blank ? [] : [{ type: 'text', text: 'Linen.' }];
        return Response.json({ id: scenario + calls, type: 'message', model: 'small', role: 'assistant', content,
          stop_reason: search ? 'tool_use' : 'end_turn',
          usage: { input_tokens: Buffer.byteLength(init.body), output_tokens: Buffer.byteLength(JSON.stringify(content)) } });
      },
      readUsage(data) {
        const { usage } = /** @type {{ usage: { input_tokens: number, output_tokens: number } }} */ (data);
        return { status: 'measured', units: units(usage.input_tokens + usage.output_tokens) };
      },
    });
    if (result.status === 'delivered') {
      assert.equal(result.text, 'Linen.');
      const saved = [...history, message, ...result.messages];
      assert.equal(saved.length, 6);
      // In an app, append the exchange atomically, then schedule compact() if turn.recordDue.
    } else assert.equal(result.reason, 'empty');
    const counts = { scenario, visible: Number(result.status === 'delivered'),
      blanks: result.attempts.filter(a => a.outcome === 'empty').length, unauthorized,
      duplicateSearches: Math.max(0, searches - 1), extraRequests: calls - 2 };
    assert.equal(searches, 1);
    assert.deepEqual(counts, { scenario, visible: Number(scenario !== 'disabled'), blanks: Number(scenario !== 'ordinary'),
      unauthorized: 0, duplicateSearches: 0, extraRequests: Number(scenario === 'funded') });
    console.log(JSON.stringify({ ...counts, costs: result.attempts.map(a => a.usage) }));
  }
} finally {
  await rm(dir, { recursive: true, force: true });
}
