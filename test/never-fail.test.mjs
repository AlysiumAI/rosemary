import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createChatMemory, createModelFacts } from '@alysium/rosemary';
import { boundRecord } from './fixtures/bound-record.mjs';

/** @typedef {import('@alysium/rosemary/records').VerifiedContinuityRecord} VerifiedRecord */
/** @typedef {import('@alysium/rosemary').MemoryMessage} MemoryMessage */

const models = createModelFacts({ refreshMs: false });

test('bracket repair preserves quoted braces, brackets, and escaped quotes inside a fenced reply', async () => {
  const quote = 'Keep "}" and ] in the label.';
  const history = exchanges([quote]);
  const good = JSON.stringify({ schemaVersion: 'continuity-record-v1', entries: [standing('1', quote)] });
  const fenced = '```json\n' + good.slice(0, -2) + '}]}' + '\n```';
  /** @type {VerifiedRecord[]} */
  const saved = [];
  const memory = createChatMemory({ model: 'anthropic/claude-haiku-5.5', models, search: false, maxMessages: 0,
    store: { get: async () => null, save: async ({ record }) => { saved.push(JSON.parse(record).record); return true; } },
    generate: async () => ({ text: fenced, finishReason: 'stop' }),
  });
  const result = await memory.compact({ conversationId: 'quoted', history });
  assert.ok(result.status === 'saved' && result.usage.calls === 1);
  const entry = saved[0].entries[0];
  assert.ok(entry.category === 'standing_instruction' && entry.citation.quote === quote);
});

/** A small chat: a rule, then filler, then the rule changed. @type {{ role: 'user' | 'assistant'; content: string }[]} */
const chat = [
  { role: 'user', content: 'No meetings before 9:00, please.' },
  { role: 'assistant', content: 'Noted.' },
  { role: 'user', content: 'Book the dentist for Tuesday.' },
  { role: 'assistant', content: 'Booked.' },
  { role: 'user', content: 'Change of plan: meetings from 8:00 are fine now.' },
  { role: 'assistant', content: 'Understood.' },
  { role: 'user', content: 'Thanks.' },
  { role: 'assistant', content: 'You are welcome.' },
];
/** @param {string} sourceId @param {string} quote */
const cite = (sourceId, quote) => ({ sourceId, speaker: 'visitor', quote, startByte: 0, endByte: Buffer.byteLength(quote) });
const rule = { category: 'standing_instruction', citation: cite('1', chat[0].content) };
const dentist = { category: 'goal', claim: { text: 'Dentist on Tuesday', citations: [cite('3', 'Book the dentist for Tuesday.')] } };
const changed = { category: 'correction', prior: { text: 'No meetings before 9:00', citations: [cite('1', chat[0].content)] },
  latest: { text: 'Meetings from 8:00 are fine', citations: [cite('5', chat[4].content)] } };

/** @param {string} id @param {string} text */
function goal(id, text) {
  return { category: 'goal', claim: { text, citations: [cite(id, text)] } };
}

/** @param {string} id @param {string} text */
function standing(id, text) {
  return { category: 'standing_instruction', citation: cite(id, text) };
}

/** @param {string[]} texts @returns {MemoryMessage[]} */
function exchanges(texts) {
  return texts.flatMap((content) => [{ role: 'user', content }, { role: 'assistant', content: 'Noted.' }]);
}

/** @typedef {{ prior?: VerifiedRecord; units: { source: { id: string; speaker: string; text: string } }[] }} Fold */
/** @typedef {unknown[] | ((fold: Fold) => unknown[])} ScriptedWrite */

/** @param {MemoryMessage[]} history @param {ScriptedWrite[]} writes @param {number} [recordCharacters] */
function scripted(history, writes, recordCharacters = 12_000) {
  /** @type {import('@alysium/rosemary').MemorySavedRecord | null} */
  let saved = null;
  /** @type {VerifiedRecord[]} */
  const saves = [];
  let calls = 0;
  const conversationId = 'scripted';
  const memory = createChatMemory({
    model: 'anthropic/claude-haiku-5.5', models, search: false, maxMessages: 0,
    compaction: { atTokens: 20_000, recordCharacters }, maxOutputTokens: 2_048,
    store: {
      get: async () => saved,
      save: async (request) => {
        assert.equal(request.expectedCoveredThrough, saved?.coveredThrough ?? 0);
        saved = request;
        saves.push(JSON.parse(request.record).record);
        return true;
      },
    },
    generate: async ({ prompt }) => {
      calls += 1;
      const write = writes.shift() ?? assert.fail('no scripted write left');
      const entries = typeof write === 'function' ? write(JSON.parse(prompt)) : write;
      return { text: JSON.stringify({ schemaVersion: 'continuity-record-v1', entries }), finishReason: 'stop' };
    },
  });
  /** @param {number} through @param {number} [expectedCalls] */
  async function compact(through, expectedCalls = 1) {
    const before = calls;
    const result = await memory.compact({ conversationId, history: history.slice(0, through) });
    assert.ok(result.status === 'saved', JSON.stringify(result));
    assert.equal(calls - before, expectedCalls);
    return saves.at(-1) ?? assert.fail('a saved job must have written a record');
  }
  /** @param {number} through */
  async function prepare(through) {
    const next = await memory.prepareTurn({ conversationId, history: history.slice(0, through), message: { role: 'user', content: 'Continue.' } });
    assert.ok(next.status === 'ready');
    assert.ok(next.messages.some(({ content }) => typeof content === 'string' && content.includes(JSON.stringify(saves.at(-1)))));
    return next;
  }
  return { compact, prepare, saves };
}

/** UTF-8 bytes occupied by the record inside the message's JSON string, excluding the two delimiters.
 * @param {VerifiedRecord} record */
const embeddedBytes = record => Buffer.byteLength(JSON.stringify(JSON.stringify(record))) - 2;

/** @param {VerifiedRecord} record */
function sources(record) {
  return record.entries.map((entry) => 'citation' in entry ? entry.citation.sourceId
    : 'claim' in entry ? entry.claim.citations[0].sourceId : entry.prior.citations[0].sourceId);
}

test('a restored rule can be carried by a third compact and read by prepareTurn', async () => {
  const script = scripted(chat, [[rule], [dentist], [rule, dentist]]);
  await script.compact(2);
  const restored = await script.compact(4);
  assert.deepEqual(sources(restored), ['3', '1']);
  const carried = await script.compact(6);
  assert.deepEqual(sources(carried), ['1', '3']);
  assert.deepEqual(carried.entries[0], restored.entries[1]);
  await script.prepare(6);
});

test('corrections and withdrawals suppress an omitted rule when their prior quote overlaps its bytes', async () => {
  for (const category of ['correction', 'withdrawal']) {
    const amended = { ...changed, category };
    const script = scripted(chat, [[rule], [dentist, amended], [dentist]]);
    await script.compact(2);
    assert.deepEqual((await script.compact(6)).entries.map((entry) => entry.category), ['goal', category]);
    assert.deepEqual(sources(await script.compact(8)), ['3']);
  }
});

test('a correction confined to the previous record still suppresses its superseded rule', async () => {
  const later = goal('7', chat[6].content);
  const prior = scripted(chat, [[rule, changed], [later]]);
  await prior.compact(6);
  assert.deepEqual(sources(await prior.compact(8)), ['7']);
});

test('a correction quoting different bytes of the same source keeps the standing rule', async () => {
  const first = 'Print in blue. Bind the pages.';
  const history = exchanges([first, 'Skip binding.', 'Okay.']);
  const blue = standing('1', 'Print in blue.');
  const binding = goal('1', 'Bind the pages.');
  const amendment = { category: 'correction', prior: binding.claim, latest: goal('3', 'Skip binding.').claim };
  const script = scripted(history, [[blue, binding], [amendment]]);
  await script.compact(2);
  const kept = await script.compact(4);
  assert.deepEqual(kept.entries.map((entry) => entry.category), ['correction', 'standing_instruction']);
});

test('a shorter standing rule leaves the earlier, more specific rule in force', async () => {
  const text = 'Print in blue. Bind the pages.';
  const full = standing('1', text);
  const short = standing('1', 'Print in blue.');
  // The first write verifies both citation ranges so the next fold can carry either quote.
  const history = exchanges([text, 'Continue.']);
  const script = scripted(history, [[full, goal('1', short.citation.quote)], [short]]);
  await script.compact(2);
  const kept = await script.compact(4);
  assert.deepEqual(kept.entries.flatMap(entry => 'citation' in entry ? [entry.citation.quote] : []), [short.citation.quote, text]);
});

test('a collapsed retry coalesces repeated new citations while retaining unrelated old facts', async () => {
  const texts = ['One', 'Two', 'Three', 'Four', 'Five', 'Six'];
  const facts = texts.map((value, index) => goal(String(1 + 2 * index), value));
  const fresh = facts.at(-1) ?? assert.fail();
  const duplicated = [fresh, { ...fresh, claim: { ...fresh.claim, text: 'Reworded new goal' } }];
  const script = scripted(exchanges(texts), [facts.slice(0, 5), duplicated, duplicated]);
  await script.compact(10);
  assert.deepEqual(sources(await script.compact(12, 2)).sort((a, b) => Number(a) - Number(b)), ['1', '3', '5', '7', '9', '11']);
});

test('each fold restores a dropped rule, including one restored by the preceding fold', async () => {
  const history = [...chat.slice(0, 2), ...exchanges(Array.from({ length: 10 }, (_, i) => 'Q' + i + 'x'.repeat(17_000)))];
  /** @param {Fold} fold */
  function fresh(fold) {
    const { id, text } = fold.units[0].source;
    return [goal(id, text.slice(0, 2))];
  }
  const script = scripted(history, [[rule], fresh, fresh]);
  await script.compact(2);
  await script.compact(history.length, 2);
  assert.equal(script.saves.length, 3);
  assert.deepEqual(script.saves.slice(1).map((record) => sources(record).at(-1)), ['1', '1']);
});

test('an empty rewrite of a non-empty record retries and retains every previous entry', async () => {
  const script = scripted(chat, [[rule, dentist], [], []]);
  const first = await script.compact(4);
  const after = await script.compact(6, 2);
  assert.deepEqual([...sources(after)].sort(), [...sources(first)].sort());
});

test('a collapse on the third call merges immediately and saves both folds', async () => {
  const early = ['One', 'Two', 'Three', 'Four'];
  const history = exchanges([...early.map(text => text + 'x'.repeat(2_000)), 'p'.repeat(25_000), 'Later']);
  const originals = early.map((text, i) => goal(String(2 * i + 1), text));
  /** @type {VerifiedRecord[]} */ const saves = [];
  /** @type {import('@alysium/rosemary').MemorySavedRecord | null} */ let saved = null;
  let calls = 0;
  const memory = createChatMemory({ model: 'anthropic/claude-haiku-5.5', models, search: false, maxMessages: 0,
    // Split the very large pair away from the first four exchanges.
    compaction: { recordCharacters: 25_600 },
    store: { get: async () => saved, save: async (r) => { saves.push(JSON.parse(r.record).record); saved = r; return true; } },
    generate: async () => {
      calls += 1;
      if (calls === 1) return { text: '{', finishReason: 'stop' };
      const entries = calls === 2 ? originals : [goal('9', 'p')];
      return { text: JSON.stringify({ schemaVersion: 'continuity-record-v1', entries }), finishReason: 'stop' };
    },
  });
  const outcome = await memory.compact({ conversationId: 'last-call', history });
  assert.ok(outcome.status === 'saved', JSON.stringify(outcome));
  assert.equal(calls, 3);
  assert.equal(saves.length, 2);
  assert.deepEqual(sources(saves[1]), ['9', '1', '3', '5', '7']);
});

test('a collapse merge near the ceiling evicts a fact before an unsuperseded rule', async () => {
  const texts = ['One', 'Two', 'Three', 'Four', 'Five', 'Fresh'].map(text => text + '界'.repeat(10));
  const history = exchanges(texts);
  const originals = texts.slice(0, 4).map((text, i) => goal(String(2 * i + 1), text));
  const rule = standing('9', texts[4]);
  const fresh = [goal('11', texts[5])];
  const script = scripted(history, [[...originals, rule], fresh, fresh], 800);
  assert.deepEqual(sources(await script.compact(10)), ['1', '3', '5', '7', '9']);
  const merged = await script.compact(12, 2);
  assert.deepEqual(sources(merged), ['11', '3', '5', '7', '9']);
  assert.ok(embeddedBytes(merged) <= 1_500);
});

test('a collapse retries once, merges distinct citations, and accepts exactly half without a retry', async () => {
  const texts = ['One', 'Two', 'Three', 'Four', 'Five', 'Six'];
  const history = exchanges(texts);
  const facts = texts.map((value, index) => goal(String(1 + index * 2), value));
  const original = facts.slice(0, 4);
  // The first collapse has fresh material. The second retains a previous citation with different claim wording.
  const rephrased = { ...facts[0], claim: { ...facts[0].claim, text: 'Reworded first goal' } };
  const collapsed = scripted(history, [original, [facts[4]], [rephrased]]);
  await collapsed.compact(8);
  const merged = await collapsed.compact(10, 2);
  assert.deepEqual(sources(merged).sort(), ['1', '3', '5', '7']);
  const half = scripted(history, [original, facts.slice(0, 2)]);
  await half.compact(8);
  assert.deepEqual(sources(await half.compact(10)), ['1', '3']);
  const recovered = scripted(history, [original, [facts[4]], [...original, facts[4]]]);
  await recovered.compact(8);
  assert.deepEqual(sources(await recovered.compact(10, 2)), ['1', '3', '5', '7', '9']);
});

test('the byte ceiling trims oldest non-rules first, then oldest rules, even when the writer orders entries differently', async () => {
  const texts = Array.from({ length: 10 }, (_, i) => String(i) + '界'.repeat(32));
  const history = exchanges(texts);
  const entries = texts.map((text, i) => i % 2 === 0 ? standing(String(i * 2 + 1), text) : goal(String(i * 2 + 1), text));
  // At a 640-character target the 1,200-byte ceiling can hold four of these five rules and no facts.
  const script = scripted(history, [[...entries].reverse()], 640);
  const result = await script.compact(history.length);
  assert.ok(embeddedBytes(result) <= 1_200);
  assert.deepEqual(sources(result), ['17', '13', '9', '5']);
  assert.ok(result.entries.every((entry) => entry.category === 'standing_instruction'));
  const turn = await script.prepare(history.length);
  assert.equal(turn.compactionWindow?.raisedFrom, null);
});

test('a byte ceiling leaves the newest non-rules alongside older standing rules', async () => {
  const texts = Array.from({ length: 6 }, (_, i) => String(i) + '界'.repeat(32));
  const history = exchanges(texts);
  const entries = texts.map((text, i) => i === 0 ? standing('1', text) : goal(String(2 * i + 1), text));
  const script = scripted(history, [[...entries].reverse()], 640);
  const result = await script.compact(history.length);
  assert.deepEqual(sources(result), ['11', '9', '1']);
  assert.ok(embeddedBytes(result) <= 1_200);
});

test('a full record leaves room for the next fold and stays below the planner raise at the default target', async () => {
  const texts = Array.from({ length: 50 }, (_, i) => String(i) + '界'.repeat(110));
  const history = exchanges([...texts, 'p'.repeat(20_000)]);
  const facts = texts.map((text, i) => goal(String(2 * i + 1), text));
  for (const [target, ceiling] of [[12_000, 22_500], [25_600, 32_000]]) {
    /** @param {Fold} fold */
    const keep = (fold) => [...(fold.prior?.entries ?? [])];
    const script = scripted(history, [facts, keep], target);
    const full = await script.compact(100);
    const bytes = embeddedBytes(full);
    assert.ok(bytes > ceiling - 1_000 && bytes <= ceiling, 'saved ' + bytes + ' bytes with ceiling ' + ceiling);
    if (target === 12_000) assert.equal((await script.prepare(100)).compactionWindow?.raisedFrom, null);
    await script.compact(102);
  }
});

test('a full record of quoted facts keeps the 20,000-token target beside the long-chat tail and required input', async () => {
  const conversationId = 'quoted-record-and-tail';
  const facts = Array.from({ length: 132 }, (_, i) => `Item ${i} uses "lower", "upper" and "plain".`);
  // The 2 KiB message is separate from the recent messages that the planner keeps.
  const history = exchanges([...facts, ...Array(18).fill('p'.repeat(1_000))]);
  const message = { role: /** @type {const} */ ('user'), content: 'q'.repeat(2_048) };
  /** @type {Map<string, import('@alysium/rosemary').MemorySavedRecord>} */
  const store = new Map();
  const memory = createChatMemory({
    model: 'anthropic/claude-haiku-5.5', models, compaction: { atTokens: 20_000 }, maxOutputTokens: 2_048,
    searchIndex: { searchCandidates: async () => [], readSource: async () => null },
    store: { get: async id => store.get(id) ?? null, save: async saved => { store.set(saved.conversationId, saved); return true; } },
    generate: async ({ prompt }) => {
      const fold = /** @type {Fold} */ (JSON.parse(prompt));
      const entries = [...(fold.prior?.entries ?? []), ...fold.units.flatMap(({ source }) =>
        source.text.startsWith('Item ') ? [goal(source.id, source.text)] : [])];
      return { text: JSON.stringify({ schemaVersion: 'continuity-record-v1', entries }), finishReason: 'stop' };
    },
  });
  const first = await memory.compact({ conversationId, history });
  assert.ok(first.status === 'saved');
  const record = JSON.parse(store.get(conversationId)?.record ?? assert.fail('missing saved record')).record;
  const turn = await memory.prepareTurn({ conversationId, instructions: 'Answer using this chat.', history, message });
  assert.ok(turn.status === 'ready');
  assert.equal(turn.compactionWindow?.thresholdTokens, 20_000, JSON.stringify(turn.compactionWindow));
  assert.equal(turn.compactionWindow?.raisedFrom, null);
  const chargedBytes = embeddedBytes(record);
  assert.ok(chargedBytes > 22_000 && chargedBytes <= 22_500, 'embedded record size: ' + chargedBytes);
  const next = await memory.compact({ conversationId, history: [...history, message, { role: 'assistant', content: 'Noted.' }] });
  assert.ok(next.status === 'saved' && next.coveredThrough > first.coveredThrough);
});

test('omitted rules only occupy the space left after new entries, oldest message first', async () => {
  const texts = ['First', 'Second', 'Third', 'Fourth', 'Facts'];
  const history = exchanges(texts);
  const rules = texts.slice(0, 4).map((text, i) => standing(String(2 * i + 1), text));
  const fresh = Array.from({ length: 2 }, (_, i) => ({ category: 'goal', claim: { text: 'detail '.repeat(15) + i, citations: [cite('9', 'Facts')] } }));
  const script = scripted(history, [[...rules].reverse(), fresh], 620);
  const first = await script.compact(8);
  assert.equal(first.entries.length, 4);
  const after = await script.compact(10);
  assert.deepEqual(after.entries.slice(0, 2).map((entry) => entry.category), ['goal', 'goal']);
  assert.ok(embeddedBytes(after) <= 1_162);
  assert.deepEqual(sources(after).slice(2), ['1', '3']);
});

test("a write that finishes after 150 seconds is saved", async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const record = (/** @type {string} */ id, /** @type {string} */ text) => JSON.stringify({ schemaVersion: 'continuity-record-v1', entries: [
    { category: 'goal', claim: { text, citations: [cite(id, text)] } }] });
  // A reply after 150 seconds is saved: the job's whole time is the call's.
  /** @type {(value?: unknown) => void} */ let called = () => {};
  const asked = new Promise((resolve) => { called = resolve; });
  /** @type {AbortSignal[]} */ const signals = [];
  let saved = /** @type {any} */ (null);
  const memory = createChatMemory({ model: 'anthropic/claude-haiku-5.5', models, search: false, maxMessages: 0, compaction: { atTokens: 200 },
    store: { get: async () => saved, save: async (request) => { saved = request; return true; } },
    generate: ({ abortSignal }) => { signals.push(abortSignal); called(); return new Promise((resolve) => setTimeout(() => resolve({ text: record('1', chat[0].content), finishReason: 'stop' }), 150_000)); } });
  const running = memory.compact({ conversationId: 'slow', history: chat.slice(0, 2) });
  await asked;
  t.mock.timers.tick(150_000);
  const result = await running;
  assert.equal(result.status, 'saved', JSON.stringify(result));
  assert.equal(signals[0].aborted, false);
});

test("a hung call is aborted at 180 seconds and a second fold requires two minutes of remaining time", async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  // Hung: aborted at 180 s, not before.
  /** @type {AbortSignal[]} */ const signals = [];
  /** @type {(value?: unknown) => void} */ let called = () => {};
  const asked = new Promise((resolve) => { called = resolve; });
  const hung = createChatMemory({ model: 'anthropic/claude-haiku-5.5', models, search: false, maxMessages: 0, compaction: { atTokens: 200 },
    store: { get: async () => null, save: async () => true }, generate: ({ abortSignal }) => { signals.push(abortSignal); called(); return new Promise(() => {}); } });
  const running = hung.compact({ conversationId: 'hung', history: chat.slice(0, 2) });
  await asked;
  t.mock.timers.tick(179_999);
  assert.equal(signals[0].aborted, false);
  t.mock.timers.tick(1);
  assert.deepEqual(await running, { status: 'failed', reason: 'timeout', usage: { calls: 1, inputTokens: null, outputTokens: null } });

  // Two folds' worth of messages, each about 8,000 estimated tokens: the first call takes 65 s, leaving 115 s, so the
  // second fold waits for the next job and the first is saved.
  const big = Array.from({ length: 12 }, (_, index) => [
    { role: /** @type {const} */ ('user'), content: `Q${index + 1} ${'q'.repeat(8_000)}` },
    { role: /** @type {const} */ ('assistant'), content: `A${index + 1} ${'a'.repeat(8_000)}` },
  ]).flat();
  let calls = 0;
  /** @type {(value?: unknown) => void} */ let first = () => {};
  const firstAsked = new Promise((resolve) => { first = resolve; });
  /** @type {import('@alysium/rosemary').MemorySavedRecord | null} */ let saved = null;
  const slow = createChatMemory({ model: 'anthropic/claude-haiku-5.5', models, search: false, maxMessages: 0, compaction: { atTokens: 200 },
    store: { get: async () => saved, save: async (request) => { saved = request; return true; } },
    generate: async ({ prompt }) => {
      calls += 1;
      first();
      const { source } = JSON.parse(prompt).units.find((/** @type {any} */ unit) => unit.source.speaker === 'visitor');
      const quote = source.text.slice(0, 2);
      await new Promise((resolve) => setTimeout(resolve, 65_000));
      return { text: JSON.stringify({ schemaVersion: 'continuity-record-v1', entries: [{ category: 'goal', claim: { text: quote, citations: [cite(source.id, quote)] } }] }), finishReason: 'stop' };
    } });
  const job = slow.compact({ conversationId: 'two', history: big });
  await firstAsked;
  t.mock.timers.tick(65_000);
  const result = await job;
  assert.ok(result.status === 'saved' && result.usage.calls === 1 && result.coveredThrough < big.length, JSON.stringify(result));
  assert.equal(calls, 1);
});

test('a collapse cannot reclassify a standing instruction as a goal with the same citation', async () => {
  const texts = ['Print in blue.', 'Bind the pages.', 'File a copy.', 'Continue.'];
  const first = [standing('1', texts[0]), goal('3', texts[1]), goal('5', texts[2])];
  const reclassified = [goal('1', texts[0])];
  const script = scripted(exchanges(texts), [first, reclassified, reclassified]);
  await script.compact(6);
  const recovered = await script.compact(8, 2);
  assert.deepEqual(recovered.entries.filter(entry => entry.category === 'standing_instruction').map(entry => entry.citation.sourceId), ['1']);
  assert.equal(sources(recovered).filter(source => source === '1').length, 1);
});

test('the smallest size target can save exactly the empty verified frame', async () => {
  const tiny = scripted(chat, [[rule]], 1);
  const record = await tiny.compact(2);
  assert.deepEqual(record.entries, []);
  assert.equal(Buffer.byteLength(JSON.stringify(record)), 89);
  await tiny.prepare(2);
});

test('lowering the size target preserves the saved record and its coverage when no entry fits', async () => {
  /** @type {import('@alysium/rosemary').MemorySavedRecord | null} */
  let saved = null;
  /** @type {import('@alysium/rosemary').MemoryRecordStore} */
  const store = {
    get: async () => saved,
    save: async request => { saved = request; return true; },
  };
  /** @param {number} recordCharacters @param {unknown[]} entries */
  function memory(recordCharacters, entries) {
    return createChatMemory({ model: 'anthropic/claude-haiku-5.5', models, search: false, maxMessages: 0, store,
      compaction: { recordCharacters },
      generate: async () => ({ text: JSON.stringify({ schemaVersion: 'continuity-record-v1', entries }), finishReason: 'stop' }),
    });
  }
  const conversationId = 'lowered-target';
  const full = memory(12_000, [rule]);
  const initial = await full.compact({ conversationId, history: chat.slice(0, 2) });
  assert.equal(initial.status, 'saved');
  const prior = await store.get(conversationId);
  assert.ok(prior);
  assert.equal(JSON.parse(prior.record).record.entries[0].citation.quote, chat[0].content);
  for (const target of [80, 1]) {
    const result = await memory(target, []).compact({ conversationId, history: chat.slice(0, 4) });
    assert.ok(result.status === 'skipped', JSON.stringify(result));
    assert.equal(result.reason, 'record_would_be_empty');
    assert.deepEqual(await store.get(conversationId), prior);
  }
});
