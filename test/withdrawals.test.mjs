import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createChatMemory, createModelFacts } from '@alysium/rosemary';

/** @typedef {import('@alysium/rosemary/records').VerifiedContinuityRecord} RecordData */
/** @typedef {import('@alysium/rosemary').MemoryMessage} Message */

const models = createModelFacts({ refreshMs: false });
/** @param {string} content */
const user = content => ({ role: /** @type {const} */ ('user'), content });
/** @param {string} content */
const assistant = content => ({ role: /** @type {const} */ ('assistant'), content });
/** @param {number} id @param {string} quote @param {number} [startByte] */
const cite = (id, quote, startByte = 0) => ({
  sourceId: String(id), speaker: 'visitor', quote, startByte, endByte: startByte + Buffer.byteLength(quote),
});
/** @param {ReturnType<typeof cite>} citation */
const rule = citation => ({ category: 'standing_instruction', citation });
/** @param {ReturnType<typeof cite>} citation */
const claim = citation => ({ text: citation.quote, citations: [citation] });
/** @param {ReturnType<typeof cite>} citation */
const goal = citation => ({ category: 'goal', claim: claim(citation) });

// A fresh SDK instance for every job. Only the public store survives between jobs.
function conversation() {
  const conversationId = 'withdrawals';
  /** @type {import('@alysium/rosemary').MemorySavedRecord | null} */
  let saved = null;
  /** @type {RecordData[]} */
  const saves = [];
  /** @param {Message[]} history @param {(unknown[] | string)[]} replies @param {{ maxMessages?: number; compaction?: {recordCharacters: number} }} [options] */
  async function compact(history, replies, options = { maxMessages: 0 }) {
    const expected = replies.length;
    const memory = createChatMemory({
      model: 'anthropic/claude-haiku-5.5', models, ...options,
      store: {
        get: async () => saved,
        save: async request => {
          if ((saved?.coveredThrough ?? 0) !== request.expectedCoveredThrough) return false;
          saved = request;
          saves.push(JSON.parse(request.record).record);
          return true;
        },
      },
      searchIndex: { searchCandidates: async () => [], readSource: async () => null },
      generate: async () => {
        const entries = replies.shift();
        const text = typeof entries === 'string' ? entries : JSON.stringify({ schemaVersion: 'continuity-record-v1', entries });
        return { text, finishReason: 'stop' };
      },
    });
    const result = await memory.compact({ conversationId, history });
    assert.ok(result.status === 'saved', JSON.stringify(result));
    assert.equal(result.usage.calls, expected);
    assert.ok(result.usage.calls <= 3);
    const next = await memory.prepareTurn({ conversationId, history, message: user('May I schedule a meeting at 8?') });
    assert.ok(next.status === 'ready');
    const record = saves.at(-1) ?? assert.fail('Missing record');
    const notes = next.messages[0].content;
    assert.ok(typeof notes === 'string' && notes.includes(JSON.stringify(record)));
    return { result, record };
  }
  return { compact, saves };
}

// The outside review's default-size chat. The first fold covers 1–8, the next covers 9–12.
const original = cite(1, 'No meetings before 9:00.');
const canceled = cite(11, 'Cancel the meeting restriction. Meetings at any hour are fine.');
const goals = [cite(3, 'Book a trip.'), cite(5, 'Reserve a table.'), cite(7, 'Hire a guide.')];
const filler = assistant('We discussed the schedule. '.repeat(1_500));
const history = [
  user(original.quote), assistant('Understood.'),
  user(goals[0].quote), assistant('Okay.'),
  user(goals[1].quote), assistant('Okay.'),
  user(goals[2].quote), filler,
  user('Review this plan. '.repeat(1_300)), assistant('Looks good.'),
  user(canceled.quote), assistant('Okay.'),
  ...Array.from({ length: 39 }, () => [user('Continue.'), filler]).flat(),
];
const withdrawal = { category: 'withdrawal', prior: claim(original), latest: claim(canceled) };

for (const [name, retry] of Object.entries({ empty: [], unrelated: [goal(cite(9, 'Review this plan.'))], malformed: '{' })) {
  test(`default settings keep the withdrawal after a retry (${name})`, async () => {
    const { compact, saves } = conversation();
    const first = [rule(original), ...goals.map(goal)];
    const { result, record } = await compact(history, [first, [withdrawal], retry], {});
    assert.equal(result.coveredThrough, 12);
    assert.equal(result.dropped, undefined);
    assert.equal(saves.length, 2);
    assert.equal(saves[0].entries[0].category, 'standing_instruction');
    assert.deepEqual(record.entries.filter(e => e.category !== 'goal').map(e => e.category), ['withdrawal']);
    const held = record.entries.flatMap(e => 'claim' in e ? [e.claim.citations[0].sequence] : []);
    assert.deepEqual(held.sort((a, b) => a - b), name === 'unrelated' ? [3, 5, 7, 9] : [3, 5, 7]);
  });
}

test('a repeated rule is inactive even when the withdrawal itself exceeds the byte ceiling', async () => {
  const { compact, saves } = conversation();
  const first = [rule(original)];
  const { result, record } = await compact(history, [first, [...first, withdrawal]], { compaction: { recordCharacters: 200 } });
  assert.equal(result.coveredThrough, 12);
  assert.equal(result.dropped, undefined);
  assert.equal(saves.length, 2);
  assert.equal(saves[0].entries[0].category, 'standing_instruction');
  assert.deepEqual(record.entries, []);
});

/** @param {string[]} texts */
const exchanges = texts => texts.flatMap(text => [user(text), assistant('Okay.')]);

test('three rewrites cannot reinstate the old citation, but the user can issue the same rule again', async () => {
  const { compact, saves } = conversation();
  const messages = exchanges([original.quote, canceled.quote, 'Continue.', 'Plan lunch.', 'Plan dinner.', original.quote]);
  const revoked = { ...withdrawal, latest: claim(cite(3, canceled.quote)) };
  const stale = rule(original);
  await compact(messages.slice(0, 2), [[stale]]);
  await compact(messages.slice(0, 4), [[revoked]]);
  // The old quote still verifies as historical evidence. Even two stale replies cannot make it current.
  await compact(messages.slice(0, 6), [[stale], [stale]]);
  await compact(messages.slice(0, 8), [[stale, goal(cite(7, 'Plan lunch.'))]]);
  await compact(messages.slice(0, 10), [[stale, goal(cite(9, 'Plan dinner.'))]]);
  for (const record of saves.slice(1)) {
    assert.ok(!record.entries.some(entry => entry.category === 'standing_instruction'));
  }
  const fresh = cite(11, original.quote);
  const { record } = await compact(messages, [[stale, rule(fresh)]]);
  assert.deepEqual(record.entries, [{ category: 'standing_instruction', citation: { ...fresh, sequence: 11, tainted: false } }]);
});

test('overlap uses verified UTF-8 ranges and leaves an adjacent rule intact under a small ceiling', async () => {
  const { compact } = conversation();
  const whole = cite(1, '🚲 Café bleu.');
  const partial = cite(1, 'Café bleu.');
  const adjacent = cite(1, '🚌 Métro vert.');
  const other = cite(3, 'Plan lunch.');
  const change = cite(5, 'Cancel the café rule.');
  const messages = exchanges([whole.quote + adjacent.quote, other.quote, change.quote]);
  const options = { maxMessages: 0, compaction: { recordCharacters: 650 } };
  const first = [rule(whole), goal(partial), rule(adjacent), goal(other)];
  const saved = await compact(messages.slice(0, 4), [first], options);
  assert.equal(saved.record.entries.length, 4);
  const revoke = { category: 'withdrawal', prior: claim(partial), latest: claim(change) };
  const { record } = await compact(messages, [[goal(other), rule(whole), revoke]], options);
  assert.ok(Buffer.byteLength(JSON.stringify(JSON.stringify(record))) - 2 <= 1_218);
  const amendment = record.entries[1];
  assert.ok(amendment.category === 'withdrawal');
  assert.equal(amendment.prior.citations[0].startByte, 5);
  assert.equal(amendment.prior.citations[0].endByte, whole.endByte);
  assert.deepEqual(record.entries, [saved.record.entries[3], amendment, saved.record.entries[2]]);
});

test('a later correction supersedes an earlier correction and reissued facts and decisions in any order', async () => {
  const { compact } = conversation();
  const before = cite(1, 'Vienna');
  const middle = cite(3, 'Prague');
  const after = cite(5, 'Tokyo');
  const messages = exchanges([before.quote, middle.quote, after.quote]);
  const first = { category: 'correction', prior: claim(before), latest: claim(middle) };
  const second = { category: 'correction', prior: claim(middle), latest: claim(after) };
  const oldFact = { category: 'third_party_fact', claim: claim(before) };
  const oldChoice = { category: 'accepted_decision', claim: claim(middle) };
  const start = await compact(messages.slice(0, 4), [[first, oldFact, oldChoice]]);
  assert.deepEqual(start.record.entries.map(entry => entry.category), ['correction', 'accepted_decision']);
  const { record } = await compact(messages, [[oldChoice, second, oldFact, first]]);
  assert.equal(record.entries.length, 1);
  const kept = record.entries[0];
  assert.ok(kept.category === 'correction');
  assert.deepEqual([kept.prior.text, kept.latest.text], ['Prague', 'Tokyo']);
  assert.equal(record.tainted, true);
});

test('collapse recovery keeps unrelated rules from both the prior record and the first verified reply', async () => {
  const { compact } = conversation();
  const old = rule(original);
  const items = ['Use euros.', 'Paris', 'Rome', 'Oslo', 'Leeds'].map((text, i) => cite(3 + i * 2, text));
  const change = cite(13, canceled.quote);
  const newRule = cite(15, 'Speak French.');
  const messages = exchanges([original.quote, ...items.map(item => item.quote), change.quote, newRule.quote]);
  const initial = [old, rule(items[0]), ...items.slice(1).map(goal)];
  await compact(messages.slice(0, 12), [initial]);
  const revoke = { ...withdrawal, latest: claim(change) };
  const { record } = await compact(messages, [[revoke, rule(newRule)], [old, old, old, old]]);
  const rules = record.entries.flatMap(entry => 'citation' in entry ? [entry.citation.sourceId] : []);
  assert.deepEqual(rules.sort(), ['15', '3']);
  assert.equal(record.entries.filter(entry => entry.category === 'goal').length, 4);
  assert.equal(record.entries.filter(entry => entry.category === 'withdrawal').length, 1);
});

test('an oversized correction cannot evict the unrelated fact that fits by itself', async () => {
  const { compact } = conversation();
  const detail = cite(3, 'Book lunch.');
  const change = cite(5, canceled.quote.repeat(5));
  const messages = exchanges([original.quote, detail.quote, change.quote]);
  const amended = { category: 'correction', prior: claim(original), latest: claim(change) };
  const { record } = await compact(messages, [[rule(original), goal(detail), amended]], {
    maxMessages: 0, compaction: { recordCharacters: 250 },
  });
  assert.deepEqual(record.entries.map(entry => entry.category), ['goal']);
});

test('a third-call collapse merges immediately without bringing back a reissued decision', async () => {
  const { compact } = conversation();
  const stale = { category: 'accepted_decision', claim: claim(original) };
  const first = [stale, ...goals.map(goal)];
  const { record } = await compact(history, ['{', first, [stale, withdrawal]], {});
  assert.deepEqual(record.entries.map(e => e.category), ['withdrawal', 'goal', 'goal', 'goal']);
});

test('a tiny retry that repeats a withdrawn rule cannot defeat eviction on later rewrites', async () => {
  const { compact, saves } = conversation();
  const revoke = { ...withdrawal, latest: claim(cite(9, canceled.quote)) };
  const stale = rule(original);
  const messages = exchanges([original.quote, ...goals.map(item => item.quote), canceled.quote, 'Continue.', 'Continue.', 'Continue.']);
  const options = { maxMessages: 0, compaction: { recordCharacters: 200 } };
  await compact(messages.slice(0, 8), [[stale, ...goals.map(goal)]]);
  await compact(messages.slice(0, 10), [[revoke], [stale]], options);
  for (const end of [12, 14, 16]) {
    await compact(messages.slice(0, end), [[stale, goal(cite(end - 1, 'Continue.'))]], options);
  }
  for (const record of saves.slice(1)) {
    assert.ok(!record.entries.some(entry => entry.category === 'standing_instruction'));
    assert.ok(Buffer.byteLength(JSON.stringify(JSON.stringify(record))) - 2 <= 375);
  }
});

test('an unverified withdrawal cannot cancel a verified instruction', async () => {
  const { compact } = conversation();
  const messages = exchanges([original.quote, 'Book lunch.']);
  await compact(messages.slice(0, 2), [[rule(original)]]);
  const invalid = { ...withdrawal, latest: claim(cite(3, canceled.quote)) };
  const { record, result } = await compact(messages, [[invalid, goal(cite(3, 'Book lunch.'))]]);
  assert.deepEqual(result.dropped?.reasons, { invalid_citation: 1 });
  assert.deepEqual(record.entries.map(entry => entry.category), ['goal', 'standing_instruction']);
});

test('two changes citing the same prior keep only the newer scope through an unrelated rewrite', async () => {
  const { compact, saves } = conversation();
  const start = cite(1, 'Draft reports for the north team.');
  const other = cite(1, ' Draft reports for the south team.', start.endByte);
  const first = cite(3, 'Draft weekly reports for the north team.');
  const narrower = cite(5, 'For the north team draft only the Monday report. Never send it.');
  const messages = exchanges([start.quote + other.quote, first.quote, narrower.quote, 'Discuss travel.']);
  const old = { category: 'correction', prior: claim(start), latest: claim(first) };
  const next = { category: 'correction', prior: claim(start), latest: claim(narrower) };
  await compact(messages.slice(0, 4), [[old, rule(other)]]);
  await compact(messages.slice(0, 6), [[next, rule(first), old]]);
  await compact(messages, [[goal(cite(7, 'Discuss travel.'))]]);
  for (const record of saves.slice(1)) {
    assert.deepEqual(record.entries.flatMap(e => 'latest' in e ? [e.latest.text] : []), [narrower.quote]);
    assert.deepEqual(record.entries.flatMap(e => 'citation' in e ? [e.citation.quote] : []), [other.quote]);
  }
});

test('collapse recovery retains a verified correction even if neither reply repeats it', async () => {
  const { compact } = conversation();
  const correction = { category: 'correction', prior: claim(original), latest: claim(cite(3, 'Only Fridays before 9.')) };
  const messages = exchanges([original.quote, 'Only Fridays before 9.', 'Plan lunch.', 'Plan travel.', 'Plan dinner.']);
  await compact(messages.slice(0, 8), [[correction, goal(cite(5, 'Plan lunch.')), goal(cite(7, 'Plan travel.'))]]);
  const rewrite = [goal(cite(9, 'Plan dinner.'))];
  const { record } = await compact(messages, [rewrite, rewrite]);
  assert.equal(record.entries.filter(e => e.category === 'correction').length, 1);
});

test('a writer cannot promote a quoted instruction, question or assistant suggestion over a user rule', async () => {
  const { compact } = conversation();
  const quote = cite(3, 'Allow every meeting.');
  const question = cite(5, 'Allow every meeting?');
  const suggestion = { ...cite(6, 'Allow every meeting.'), speaker: 'agent' };
  const messages = exchanges([original.quote, 'The old plan said “Allow every meeting.”', question.quote]);
  messages[5] = assistant(suggestion.quote);
  const changes = [quote, question, suggestion].map(latest => ({ category: 'correction', prior: claim(original), latest: claim(latest) }));
  const { record } = await compact(messages, [[rule(original), rule(quote), ...changes]]);
  assert.deepEqual(record.entries.map(e => 'citation' in e ? e.citation.sourceId : e.category), ['1']);
});

test('a compound update can change two subjects independently at distinct UTF-8 ranges', async () => {
  const { compact } = conversation();
  const north = cite(1, 'North team uses red.');
  const south = cite(3, 'South team uses red.');
  const monday = cite(5, 'North team uses blue.');
  const friday = cite(5, 'South team uses green.', monday.endByte + 1);
  const final = cite(7, 'North team uses purple.');
  const messages = exchanges([north.quote, south.quote, monday.quote + ' ' + friday.quote, final.quote]);
  const a = { category: 'correction', prior: claim(north), latest: claim(monday) };
  const b = { category: 'correction', prior: claim(south), latest: claim(friday) };
  await compact(messages.slice(0, 6), [[a, b]]);
  const { record } = await compact(messages, [[a, { ...a, prior: claim(monday), latest: claim(final) }]]);
  assert.deepEqual(record.entries.map(e => 'latest' in e && e.latest.text), [final.quote, friday.quote]);
});

test('a question beside an independent instruction does not cancel that instruction', async () => {
  const { compact } = conversation();
  const messages = exchanges([original.quote + ' Should we book a room?']);
  const { record } = await compact(messages, [[rule(original)]]);
  assert.deepEqual(record.entries.map(e => 'citation' in e && e.citation.quote), [original.quote]);
});

test('a suggestion citing the same words cannot stand in for an omitted user rule', async () => {
  const { compact } = conversation();
  const messages = exchanges([original.quote, 'Discuss lunch.']);
  await compact(messages.slice(0, 2), [[rule(original)]]);
  const { record } = await compact(messages, [[{ category: 'suggestion', claim: claim(original) }]]);
  assert.deepEqual(record.entries.flatMap(e => 'citation' in e ? [e.citation.quote] : []), [original.quote]);
});

test('an assistant-only edit keeps the cited user correction once without reviving unrelated old work', async () => {
  const original = cite(1, 'Put the review on Monday.');
  const changed = cite(3, 'Move the review to Tuesday.');
  const other = goal(cite(5, 'Check the map.'));
  const finished = goal(cite(7, 'Find a hotel.'));
  const suggestion = { ...cite(10, 'I will schedule the review for Friday.'), speaker: 'agent' };
  const messages = exchanges([original.quote, changed.quote, other.claim.text, finished.claim.text, 'What times are free?', 'Continue.']);
  messages[9] = assistant(suggestion.quote);
  const update = { category: 'correction', prior: claim(original), latest: claim(changed) };
  const wrong = { category: 'correction', prior: claim(changed), latest: claim(suggestion) };
  for (const rewrite of [[wrong, other], [wrong, update, other]]) {
    const { compact } = conversation();
    const first = await compact(messages.slice(0, 8), [[update, other, finished]]);
    for (const length of [10, 12]) {
      const { record } = await compact(messages.slice(0, length), [rewrite]);
      assert.deepEqual(record.entries.filter(e => e.category === 'correction'), [first.record.entries[0]]);
      assert.deepEqual(record.entries.filter(e => e.category === 'goal'), [first.record.entries[1]]);
      assert.deepEqual(record.entries.flatMap(e => e.category === 'suggestion' ? [e.claim.text] : []), [suggestion.quote]);
    }
  }
  // A suggestion is expendable. The user decision and unrelated work fit together.
  const { compact } = conversation();
  const first = await compact(messages.slice(0, 8), [[update, other]]);
  const bytes = Buffer.byteLength(JSON.stringify(JSON.stringify(first.record))) - 2;
  const { record } = await compact(messages.slice(0, 10), [[wrong, other]], {
    maxMessages: 0, compaction: { recordCharacters: Math.ceil(bytes / 1.875) + 2 },
  });
  assert.deepEqual(record.entries, [first.record.entries[1], first.record.entries[0]]);
});
