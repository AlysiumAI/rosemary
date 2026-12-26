import assert from 'node:assert/strict';
import { test } from 'node:test';
import { planMemoryTurn } from '@alysium/rosemary/core';
import { prepareContinuitySnapshot } from '@alysium/rosemary/records';

/** @type {import('@alysium/rosemary/core').SourceHistoryGroup[]} */
const history = [
  { sequence: 1, events: [{ id: 'opening', sequence: 1, role: 'assistant', content: 'Agent opens.' }] },
  { sequence: 2, events: [{ id: 'question', sequence: 2, role: 'user', content: 'Visitor asks.' },
    { id: 'reply', sequence: 3, role: 'assistant', content: 'Agent replies.' }] },
  { sequence: 3, events: [{ id: 'follow-up', sequence: 4, role: 'assistant', content: 'Agent adds a note.' }] },
  { sequence: 4, events: [{ id: 'unanswered', sequence: 5, role: 'user', content: 'Visitor adds context.' }] },
];
/** @type {import('@alysium/rosemary/core').MemoryTurn<import('@alysium/rosemary/core').SourceHistoryGroup>} */
const turn = { conversationId: 'source-events', modelId: 'fixture/source', mode: 'recent',
  history, requiredInput: 'Keep current exactly once.', maxInputTokens: 100 };
/** @type {import('@alysium/rosemary/core').MemoryTurnPorts<import('@alysium/rosemary/core').SourceHistoryGroup>} */
const ports = { estimator: { version: 'source-count-v1',
  estimateInputTokens: ({ history, checkpoint }) => 1 + history.reduce((n, group) => n + group.events.length, 0) + (checkpoint ? 1 : 0) },
  checkpoints: { async load() { return { status: 'missing' }; } } };

test('public planner counts real source events, retaining complete groups and exact current input', async () => {
  const all = await planMemoryTurn({ ...turn, recentMessageLimit: 5 }, ports);
  assert.ok(all.status === 'ready');
  assert.deepEqual(all.history, history);
  assert.equal(all.requiredInput, turn.requiredInput);
  const bounded = await planMemoryTurn({ ...turn, recentMessageLimit: 4 }, ports);
  assert.ok(bounded.status === 'ready');
  assert.deepEqual(bounded.history.map((group) => group.sequence), [2, 3, 4]);
  const whole = await planMemoryTurn({ ...turn, recentMessageLimit: 3 }, ports);
  assert.ok(whole.status === 'ready');
  assert.deepEqual(whole.history.map((group) => group.sequence), [3, 4]);
});

test('public snapshot preserves authorized source events without inventing reply lineage', () => {
  const rows = history.flatMap((group) => group.events).map((event) => ({
    conversationId: 'source-events', id: event.id, sequence: event.sequence, role: event.role,
    authorized: true, visible: true, lineage: { version: /** @type {const} */ (1), state: /** @type {const} */ ('source_event') },
    parts: [{ kind: /** @type {const} */ ('text'), text: event.content,
      provenance: event.role === 'user' ? /** @type {const} */ ('authored') : /** @type {const} */ ('delivered') }],
  }));
  const result = prepareContinuitySnapshot({ conversationId: 'source-events', fromSequence: 1, throughSequence: 5, rows });
  assert.ok(result.status === 'prepared');
  assert.equal(result.snapshot.units.length, 5);
  assert.ok(result.snapshot.units.every((unit) => unit.kind === 'source_event'));
  assert.deepEqual(result.snapshot.sources.map((source) => [source.id, source.speaker]), [
    ['opening', 'agent'], ['question', 'visitor'], ['reply', 'agent'], ['follow-up', 'agent'], ['unanswered', 'visitor'],
  ]);
  assert.equal(result.snapshot.omitted.unverifiedLineage, 0);
  const revoked = prepareContinuitySnapshot({ conversationId: 'source-events', fromSequence: 1, throughSequence: 5,
    rows: rows.map((row) => ({ ...row, authorized: row.id !== 'opening' })) });
  assert.ok(revoked.status === 'prepared');
  assert.ok(!revoked.snapshot.sources.some((source) => source.id === 'opening'));
  assert.equal(revoked.snapshot.omitted.unauthorized, 1);
});

test('source-event tails and fallbacks count actual messages without splitting larger groups', async () => {
  const compacted = await planMemoryTurn({ ...turn, mode: 'compaction', checkpointId: 'source-checkpoint', recentMessageLimit: 3 }, {
    ...ports, checkpoints: { async load() { return { status: 'ready',
      checkpoint: { id: 'source-checkpoint', coveredThrough: 2, record: 'Verified earlier facts' } }; } },
  });
  assert.ok(compacted.status === 'ready' && compacted.mode === 'compaction');
  assert.deepEqual(compacted.history.map((group) => group.sequence), [3, 4]);
  const fallback = await planMemoryTurn({ ...turn, mode: 'compaction', checkpointId: 'revoked', recentMessageLimit: 4 }, {
    ...ports, checkpoints: { async load() { return { status: 'revoked' }; } },
  });
  assert.ok(fallback.status === 'ready' && fallback.mode === 'fallback');
  assert.equal(fallback.fallbackReason, 'checkpoint_revoked');
  assert.equal('checkpoint' in fallback, false);
  assert.deepEqual(fallback.history.map((group) => group.sequence), [2, 3, 4]);
  const oversizedGroup = [{ sequence: 1, events: history.flatMap((group) => group.events).slice(0, 3) }];
  const bounded = await planMemoryTurn({ ...turn, history: oversizedGroup, recentMessageLimit: 2 }, ports);
  assert.ok(bounded.status === 'ready');
  assert.deepEqual(bounded.history, []);
  assert.equal(bounded.requiredInput, turn.requiredInput);
  const overflow = await planMemoryTurn({ ...turn, recentMessageLimit: 0, maxInputTokens: 0 }, ports);
  assert.equal(overflow.status, 'refused');
  assert.equal(overflow.reason, 'required_input_overflow');
});

test('malformed source event identities/order/roles refuse before an estimator or checkpoint read', async () => {
  for (const change of /** @type {((groups: import('@alysium/rosemary/core').SourceHistoryGroup[]) => void)[]} */ ([
    (groups) => { groups[1] = { ...groups[1], events: [{ ...groups[1].events[0], id: 'opening' }] }; },
    (groups) => { groups[1] = { ...groups[1], events: [{ ...groups[1].events[0], sequence: 0 }] }; },
    (groups) => { groups[1] = { ...groups[1], events: [] }; },
    (groups) => { groups[1] = { ...groups[1], events: [{ ...groups[1].events[0], role: /** @type {'user'} */ ('tool') }] }; },
  ])) {
    const source = structuredClone(history); change(source);
    const result = await planMemoryTurn({ ...turn, history: source }, {
      estimator: { version: 'must-not-estimate', estimateInputTokens() { throw new Error('Unexpected estimate'); } },
      checkpoints: { async load() { throw new Error('Unexpected read'); } },
    });
    assert.deepEqual(result, { status: 'refused', reason: 'invalid_source_history', estimatorVersion: 'must-not-estimate' });
  }
});

test('source-event opt-in preserves authorization and the legacy hidden/orphan exclusion', async () => {
  const base = { conversationId: 'source-events', authorized: true, visible: true,
    parts: [{ kind: /** @type {const} */ ('text'), text: 'Agent opens.', provenance: /** @type {const} */ ('delivered') }] };
  const source = prepareContinuitySnapshot({ conversationId: 'source-events', fromSequence: 1, throughSequence: 5, rows: [
    { ...base, id: 'authorized', sequence: 1, role: 'assistant', lineage: { version: 1, state: 'source_event' } },
    { ...base, id: 'legacy-orphan', sequence: 2, role: 'assistant', lineage: { version: 1, state: 'current_reply', questionId: 'absent' } },
    { ...base, id: 'hidden', sequence: 3, role: 'assistant', visible: false, lineage: { version: 1, state: 'source_event' } },
    { ...base, id: 'revoked', sequence: 4, role: 'assistant', authorized: false, lineage: { version: 1, state: 'source_event' } },
    { ...base, id: 'other-conversation', sequence: 5, conversationId: 'different', role: 'assistant', lineage: { version: 1, state: 'source_event' } },
  ] });
  assert.ok(source.status === 'prepared');
  assert.deepEqual(source.snapshot.sources.map((row) => row.id), ['authorized']);
  const { validateContinuityRecord } = await import('@alysium/rosemary/records');
  const candidate = { schemaVersion: 'continuity-record-v1', entries: [{ category: 'goal',
    claim: { text: 'Agent opens.', citations: [{ sourceId: 'authorized', speaker: 'agent',
      quote: 'Agent opens.', startByte: 0, endByte: 12 }] } }] };
  assert.equal(validateContinuityRecord(candidate, source.snapshot).status, 'validated');
  candidate.entries[0].claim.citations[0].speaker = 'visitor';
  assert.equal(validateContinuityRecord(candidate, source.snapshot).status, 'rejected');
});
