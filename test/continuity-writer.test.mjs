import assert from 'node:assert/strict';
import { test } from 'node:test';

import { planMemoryTurn, prepareMemoryCheckpoint } from '@alysium/rosemary/core';
import {
  CONTINUITY_RECORD_SCHEMA_VERSION, createContinuitySizer, prepareContinuitySnapshot, writeContinuityRecord,
} from '@alysium/rosemary/records';
import { createInMemoryHost } from '@alysium/rosemary/testing';

/** @typedef {import('@alysium/rosemary/records').ContinuityWriterPorts} WriterPorts */
/** @typedef {import('@alysium/rosemary/records').ContinuityWriterRequest} WriterRequest */
/** @typedef {import('@alysium/rosemary/records').ContinuityWriterAttempt} WriterAttempt */
/** @typedef {import('@alysium/rosemary/records').ContinuityWriterDispatch} WriterDispatch */
/** @typedef {import('@alysium/rosemary/records').ContinuityWriterInput} WriterInput */
/** @typedef {import('@alysium/rosemary/records').ContinuityProviderReply} ProviderReply */
/** @typedef {import('@alysium/rosemary/records').ContinuityProviderReport} ProviderReport */
/** @typedef {import('@alysium/rosemary/records').ContinuityWriterResult} ContinuityResult */
/** @typedef {import('@alysium/rosemary/records').ContinuityTranscriptRow} TranscriptRow */
/** @typedef {import('@alysium/rosemary/core').HistoryGroup} HistoryGroup */

const primary = 'anthropic/fixture-writer';
const backup = 'openai/fixture-writer';
const opaqueTags = [
  'ljsLdTrk0Qb2CFHFTKnzqvFA8MZ35_NI',
  'fMTdPrWCC24q3os7_iWczxwsA0xY8UZ8',
  'ji12NbMCoYk4b1zNWC0h4F5V6hXmfVtY',
];
const usage = /** @type {const} */ ({
  status: 'known',
  usage: { inputTokens: 22, outputTokens: 19, providerCostUsd: 0.001 },
});
const references = new Map([
  [12_000, 400],
  [10_800, 360],
  [15_000, 500],
  [9_600, 320],
  [7_800, 260],
  [64_000, 2_000],
]);

/** @param {string} modelId */
function model(modelId) {
  const sizer = createContinuitySizer(
    {
      modelId,
      calibrationId: 'synthetic-writer-test',
      contextWindowTokens: 4_000,
      reservedOutputTokens: 500,
    },
    (parts) => ({
      estimate: parts.reduce(
        (total, part) => total + (references.get(part.text.length) ?? part.text.length),
        0
      ),
      quality: 'calibrated',
      family: 'fixture-model-family',
      estimatorVersion: 'fixture-estimator-1',
      marginApplied: 1,
    })
  );
  assert.ok(sizer.status === 'ready');
  return { sizer, contextWindowTokens: 4_000, maxOutputTokens: 500 };
}

/** @param {number} through @param {number} [from] @param {readonly number[]} [pasted] */
function snapshot(through, from = 1, pasted = []) {
  const checked = prepareContinuitySnapshot({
    conversationId: 'private-synthetic-conversation',
    fromSequence: from,
    throughSequence: through,
    rows: Array.from({ length: through - from + 1 }, (_, i) => ({
      conversationId: 'private-synthetic-conversation',
      sequence: from + i,
      id: 'source-' + (from + i),
      authorized: true,
      visible: true,
      role: 'user',
      lineage: { version: 1, state: 'closed', reason: 'failed' },
      parts: [
        {
          kind: 'text',
          text: 'A goal.',
          provenance: pasted.includes(from + i) ? 'pasted' : 'authored',
        },
      ],
    })),
  });
  assert.ok(checked.status === 'prepared');
  return checked.snapshot;
}

/** @param {import('@alysium/rosemary/records').ContinuityFoldUnit} unit */
function unitId(unit) {
  if (unit.kind === 'answered') return unit.question.id + '>' + unit.answer.id;
  return unit.kind === 'unanswered' ? unit.question.id : unit.kind;
}

/** @param {number} [size] @param {number} [source] */
function candidate(size = 10, source = 1) {
  return {
    schemaVersion: CONTINUITY_RECORD_SCHEMA_VERSION,
    entries: [
      {
        category: 'goal',
        claim: {
          text: 'a'.repeat(size),
          citations: [
            {
              sourceId: 'source-' + source,
              speaker: 'visitor',
              quote: 'A goal.',
              startByte: 0,
              endByte: 7,
            },
          ],
        },
      },
    ],
  };
}

/** @param {unknown} [record] @param {string} [modelId] @returns {ProviderReply} */
function complete(record = candidate(), modelId = primary) {
  return {
    status: 'complete',
    candidate: record,
    routingMetadata: modelId,
    generationId: 'fixture-generation',
    usage,
  };
}

/** @param {'length' | 'partial' | 'failed'} status @returns {ProviderReply} */
function incomplete(status) {
  return {
    status,
    routingMetadata: primary,
    generationId: 'fixture-generation',
    usage: status === 'partial' ? { status: 'partial', usage: { inputTokens: 22 } } : usage,
  };
}

/**
 * @param {ProviderReply[]} replies
 * @param {Partial<WriterPorts>} [injections]
 * @param {Partial<WriterRequest>} [overrides]
 */
function fixture(replies, injections, overrides) {
  /** @type {WriterAttempt[]} */
  const reserved = [];
  /** @type {WriterDispatch[]} */
  const dispatched = [];
  /** @type {[string, ProviderReport][]} */
  const reported = [];
  /** @type {WriterInput[]} */
  const rendered = [];
  /** @type {string[]} */
  const events = [];
  /** @type {WriterPorts} */
  const ports = {
    renderPlanningInput(units) {
      return [{ kind: 'prose', text: 'plan'.repeat(300 * units.length) }];
    },
    renderInput(input) {
      rendered.push(input);
      return [{ kind: 'structured', text: JSON.stringify(input) }];
    },
    select(selection) {
      events.push('select');
      return {
        outcome: 'selected',
        primaryModelId: selection.configuredModelId,
        providerOptions: {
          gateway: {
            models: selection.allowlistedModelIds.filter(
              (modelId) => modelId !== selection.configuredModelId
            ),
            tags: ['stale-private-tag'],
            fixtureHelperOption: true,
          },
        },
      };
    },
    async reserve(attempt) {
      events.push('reserve');
      reserved.push(attempt);
      return { status: 'admitted', attemptKey: 'attempt-' + attempt.ordinal };
    },
    async claimDispatch(key) {
      events.push('claim');
      const ordinal = Number(key.slice('attempt-'.length));
      return { status: 'dispatch', gatewayTag: opaqueTags[ordinal - 1] };
    },
    async report(key, outcome) {
      events.push('report');
      reported.push([key, outcome]);
    },
    confirmServedModel(routingMetadata) {
      return typeof routingMetadata === 'string'
        ? { modelId: routingMetadata, providerId: 'fixture-runtime' }
        : undefined;
    },
    async withinDeadline(_ms, generate) {
      return { status: 'returned', reply: await generate(new globalThis.AbortController().signal) };
    },
    async generate(call) {
      events.push('generate');
      dispatched.push(call);
      const reply = replies.shift();
      assert.ok(reply);
      return reply;
    },
    ...injections,
  };

  /** @type {WriterRequest} */
  const request = {
    snapshot: snapshot(1),
    configuredModelId: primary,
    models: [model(primary), model(backup)],
    maxFolds: 3,
    maxAttempts: 3,
    writeOutputTokens: 200,
    condenseOutputTokens: 150,
    timeoutMs: 10,
    ...overrides,
  };
  return {
    run: () => writeContinuityRecord(request, ports),
    reserved,
    dispatched,
    reported,
    rendered,
    events,
  };
}

test('should send one admitted tagged attempt and verify the actual selected fallback model', async () => {
  const f = fixture([complete(candidate(150), backup)]);
  const result = await f.run();
  assert.ok(result.status === 'written');
  assert.equal(result.servedModel.modelId, backup);
  assert.equal(result.sizing.modelId, backup);
  assert.ok(result.recordTokens > result.sizing.recordCapTokens);
  assert.ok(result.recordTokens <= result.sizing.softCapTokens);
  assert.equal(result.record.frame, 'user_data');
  assert.deepEqual(f.events, ['select', 'reserve', 'claim', 'generate', 'report']);
  assert.deepEqual(f.dispatched[0].providerOptions, {
    gateway: { models: [backup], fixtureHelperOption: true, tags: [opaqueTags[0]] },
  });
  assert.equal(f.dispatched[0].maxRetries, 0);
  assert.deepEqual(Object.keys(f.dispatched[0]).sort(), [
    'maxOutputTokens',
    'maxRetries',
    'modelId',
    'parts',
    'providerOptions',
  ]);
  assert.doesNotMatch(
    JSON.stringify(f.dispatched[0]),
    /private-synthetic-conversation|stale-private-tag|attempt-1/
  );
  assert.deepEqual(f.reported, [
    [
      'attempt-1',
      {
        ...usage,
        servedModel: { modelId: backup, providerId: 'fixture-runtime' },
        generationId: 'fixture-generation',
      },
    ],
  ]);
});

test('should refuse an unavailable allowlist or admission claim before making a call', async () => {
  const noModel = fixture([], { select: () => ({ outcome: 'unavailable' }) });
  assert.deepEqual(await noModel.run(), {
    status: 'failed',
    reason: 'no_qualified_writer',
    attempts: 0,
  });
  assert.deepEqual(noModel.reserved, []);
  const reserve = fixture([], { reserve: async () => ({ status: 'refused' }) });
  assert.deepEqual(await reserve.run(), {
    status: 'failed',
    reason: 'admission_refused',
    attempts: 0,
  });
  assert.deepEqual(reserve.dispatched, []);
  const claim = fixture([], { claimDispatch: async () => ({ status: 'refused' }) });
  assert.deepEqual(await claim.run(), {
    status: 'failed',
    reason: 'admission_refused',
    attempts: 0,
  });
  assert.deepEqual(claim.dispatched, []);
});

test('should discard a reply with missing or unapproved served model after reporting it', async () => {
  for (const routingMetadata of [undefined, 'google/unlisted']) {
    const f = fixture([{ ...complete(), routingMetadata }]);
    assert.deepEqual(await f.run(), { status: 'failed', reason: 'unverified_model', attempts: 1 });
    assert.equal(f.reported.length, 1);
    assert.equal(f.reported[0][1].servedModel?.modelId, routingMetadata);
  }
});

test('should report ambiguous timeout and partial output without making a retry', async () => {
  /** @type {(reply: ProviderReply) => void} */
  let deliverLate = () => assert.fail('The provider was never started');
  /** @type {Promise<ProviderReply>} */
  const pending = new Promise((resolve) => {
    deliverLate = resolve;
  });
  let providerCalls = 0;
  /** @type {AbortSignal | undefined} */
  let providerSignal;
  const timeout = fixture([], {
    async generate(_request, signal) {
      providerCalls += 1;
      providerSignal = signal;
      return pending;
    },
    async withinDeadline(ms, generate) {
      assert.equal(ms, 10);
      const abort = new globalThis.AbortController();
      void generate(abort.signal);
      abort.abort();
      return { status: 'timeout' };
    },
  });
  assert.deepEqual(await timeout.run(), { status: 'failed', reason: 'timeout', attempts: 1 });
  assert.equal(providerCalls, 1);
  assert.ok(providerSignal?.aborted);
  deliverLate(complete());
  await pending;
  assert.deepEqual(timeout.reported, [['attempt-1', { status: 'unknown' }]]);

  const partial = fixture([incomplete('partial')]);
  assert.deepEqual(await partial.run(), {
    status: 'failed',
    reason: 'partial_output',
    attempts: 1,
  });
  assert.deepEqual(partial.reported, [
    [
      'attempt-1',
      {
        status: 'partial',
        usage: { inputTokens: 22 },
        generationId: 'fixture-generation',
        servedModel: { modelId: primary, providerId: 'fixture-runtime' },
      },
    ],
  ]);
  assert.equal(partial.dispatched.length, 1);
});

test('should admit one length retry at twice the output allowance and stop at the next length stop', async () => {
  const retried = fixture([incomplete('length'), complete()]);
  assert.equal((await retried.run()).status, 'written');
  assert.deepEqual(
    retried.reserved.map(({ kind, ordinal }) => [kind, ordinal]),
    [
      ['writer', 1],
      ['length_retry', 2],
    ]
  );
  assert.deepEqual(
    retried.dispatched.map((call) => call.maxOutputTokens),
    [200, 400]
  );
  assert.deepEqual(
    retried.dispatched.map((call) => call.providerOptions.gateway.tags),
    [[opaqueTags[0]], [opaqueTags[1]]]
  );
  assert.equal(retried.reported.length, 2);

  const twice = fixture([incomplete('length'), incomplete('length')]);
  assert.deepEqual(await twice.run(), { status: 'failed', reason: 'length_limit', attempts: 2 });
  assert.equal(twice.dispatched.length, 2);

  const cap = fixture([incomplete('length')], {}, { maxAttempts: 1 });
  assert.deepEqual(await cap.run(), { status: 'failed', reason: 'attempt_limit', attempts: 1 });
  assert.equal(cap.reserved.length, 1);

  const modelLimit = fixture([incomplete('length')], {}, { writeOutputTokens: 300 });
  assert.deepEqual(await modelLimit.run(), {
    status: 'failed',
    reason: 'fold_over_budget',
    attempts: 1,
    maxInputTokens: 0, // no writer model accepts a 600-token output allowance
  });
  assert.equal(modelLimit.reserved.length, 1);
});

test('should fail a cut-off reply as length_limit after one attempt when lengthRetry is false', async () => {
  const once = fixture([incomplete('length')], {}, { lengthRetry: false });
  assert.deepEqual(await once.run(), { status: 'failed', reason: 'length_limit', attempts: 1 });
  assert.deepEqual(
    once.reserved.map(({ kind }) => kind),
    ['writer']
  );
  assert.equal(once.reported.length, 1);
});

test('should condense only above the soft cap and discard after two unsuccessful passes', async () => {
  const long = candidate(450);
  const trimmed = fixture([complete(long), complete(long), complete()]);
  assert.equal((await trimmed.run()).status, 'written');
  // Each input gives the model its ceiling in characters: 90%, then 80% and 65%, of the 12,000-character record.
  assert.deepEqual(
    trimmed.rendered.map(({ kind, targetTokens, maxCharacters }) => [kind, targetTokens, maxCharacters]),
    [
      ['write', 360, 10_800],
      ['condense', 320, 9_600],
      ['condense', 260, 7_800],
    ]
  );
  assert.deepEqual(
    trimmed.reserved.map(({ kind }) => kind),
    ['writer', 'condense', 'condense']
  );
  const exhausted = fixture([complete(long), complete(long), complete(long)]);
  assert.deepEqual(await exhausted.run(), {
    status: 'failed',
    reason: 'condense_exhausted',
    attempts: 3,
  });
  const length = fixture([complete(long), incomplete('length')]);
  assert.deepEqual(await length.run(), { status: 'failed', reason: 'length_limit', attempts: 2 });
  const refused = fixture([complete(long)], {
    async reserve(attempt) {
      return attempt.kind === 'writer'
        ? { status: 'admitted', attemptKey: 'attempt-1' }
        : { status: 'refused' };
    },
  });
  assert.deepEqual(await refused.run(), {
    status: 'failed',
    reason: 'admission_refused',
    attempts: 1,
  });
  assert.equal(refused.dispatched.length, 1);
});

test('should move the write ceiling and both condense points with a smaller record size', async () => {
  // One token per 30 characters, for a 6,000-character record: a soft cap of 7,500 characters, 250 tokens.
  const sizer = createContinuitySizer(
    { modelId: primary, calibrationId: 'synthetic-writer-test', contextWindowTokens: 4_000, reservedOutputTokens: 500, recordCharacters: 6_000 },
    (parts) => ({
      estimate: Math.ceil(parts.reduce((total, part) => total + part.text.length, 0) / 30),
      quality: 'calibrated',
      family: 'fixture-model-family',
      estimatorVersion: 'fixture-estimator-1',
      marginApplied: 1,
    })
  );
  assert.ok(sizer.status === 'ready');
  const long = candidate(8_000);
  const scaled = fixture([complete(long), complete(long), complete()], {}, {
    models: [{ sizer, contextWindowTokens: 4_000, maxOutputTokens: 500 }],
  });
  assert.equal((await scaled.run()).status, 'written');
  assert.deepEqual(
    scaled.rendered.map(({ kind, maxCharacters }) => [kind, maxCharacters]),
    [
      ['write', 5_400],
      ['condense', 4_800],
      ['condense', 3_900],
    ]
  );
});

test('should use bounded chronological folds and reject a citation from an unseen fold', async () => {
  const span = snapshot(2);
  const f = fixture([complete(), complete(candidate(10, 2))], {}, { snapshot: span });
  assert.equal((await f.run()).status, 'written');
  assert.deepEqual(
    f.rendered.map((input) =>
      input.units.map((unit) => (unit.kind === 'unanswered' ? unit.question.id : unit.kind))
    ),
    [['source-1'], ['source-2']]
  );
  assert.equal(f.rendered[0].prior, undefined);
  assert.equal(f.rendered[1].prior?.frame, 'user_data');
  const early = fixture([complete(candidate(10, 2))], {}, { snapshot: span });
  assert.deepEqual(await early.run(), { status: 'failed', reason: 'invalid_record', attempts: 1 });
});

test('should save what one run covers and continue in the next run when the new messages need more folds', async () => {
  // Five new messages need five folds, and one run writes at most two.
  const span = snapshot(5);
  const first = fixture([complete(), complete(candidate(10, 2))], {}, { snapshot: span, maxFolds: 2 });
  const one = await first.run();
  assert.ok(one.status === 'written');
  assert.equal(one.coveredThrough, 2);
  assert.deepEqual(
    first.rendered.map(({ units }) => units.map(unitId)),
    [['source-1'], ['source-2']]
  );

  const second = fixture([complete(candidate(10, 3)), complete(candidate(10, 4))], {}, {
    snapshot: span,
    maxFolds: 8,
    maxAttempts: 2,
    previous: { record: one.record, coveredThrough: one.coveredThrough },
  });
  const two = await second.run();
  assert.ok(two.status === 'written');
  assert.equal(two.coveredThrough, 4, 'each fold needs an attempt, so attempts cap the run too');
  assert.deepEqual(
    second.rendered.map(({ units }) => units.map(unitId)),
    [['source-3'], ['source-4']]
  );

  const third = fixture([complete(candidate(10, 5))], {}, {
    snapshot: span,
    maxFolds: 2,
    previous: { record: two.record, coveredThrough: two.coveredThrough },
  });
  const three = await third.run();
  assert.ok(three.status === 'written');
  assert.equal(three.coveredThrough, 5);
  assert.deepEqual(
    third.rendered.map(({ units }) => units.map(unitId)),
    [['source-5']]
  );
});

test('should save the folds written before attempts run out and continue in the next run', async () => {
  // Fold 1 needs a length retry, so fold 3 has no attempt left.
  const span = snapshot(3);
  const first = fixture([incomplete('length'), complete(), complete(candidate(10, 2))], {}, { snapshot: span });
  const one = await first.run();
  assert.deepEqual(
    first.rendered.map(({ units }) => units.map(unitId)),
    [['source-1'], ['source-1'], ['source-2']]
  );
  assert.ok(one.status === 'written');
  assert.equal(one.coveredThrough, 2);
  assert.equal(one.attempts, 3);

  const second = fixture([complete(candidate(10, 3))], {}, {
    snapshot: span,
    previous: { record: one.record, coveredThrough: one.coveredThrough },
  });
  const two = await second.run();
  assert.ok(two.status === 'written');
  assert.equal(two.coveredThrough, 3);
});

test('should stop compaction at a message too big for one fold and name the limit it hit', async () => {
  // Each model reads at most 2,000 tokens per fold; message 3 alone needs 2,001.
  /** @type {Partial<WriterPorts>} */
  const oversized = {
    renderPlanningInput: (units) => [
      {
        kind: 'prose',
        text: units.map((unit) => 'p'.repeat(unitId(unit) === 'source-3' ? 2_001 : 1_200)).join(''),
      },
    ],
  };
  const span = snapshot(4);
  const before = fixture([complete(), complete(candidate(10, 2))], oversized, { snapshot: span });
  const saved = await before.run();
  assert.ok(saved.status === 'written');
  assert.equal(saved.coveredThrough, 2, 'the run saves the messages before it');

  const at = fixture([], oversized, {
    snapshot: span,
    previous: { record: saved.record, coveredThrough: saved.coveredThrough },
  });
  assert.deepEqual(await at.run(), {
    status: 'failed',
    reason: 'fold_over_budget',
    attempts: 0,
    maxInputTokens: 2_000,
  });
  assert.deepEqual(at.events, [], 'nothing is split, cut or sent');
});

test('should build on the last saved record and fold only the messages after its coveredThrough', async () => {
  const first = fixture([complete()]);
  const saved = await first.run();
  assert.ok(saved.status === 'written');
  assert.equal(saved.coveredThrough, 1);

  const next = fixture([complete(candidate(10, 2)), complete(candidate(10, 3))], {}, {
    snapshot: snapshot(3),
    previous: { record: saved.record, coveredThrough: saved.coveredThrough },
  });
  const result = await next.run();
  assert.ok(result.status === 'written');
  assert.equal(result.coveredThrough, 3);
  assert.deepEqual(
    next.rendered.map(({ units }) => units.map(unitId)),
    [['source-2'], ['source-3']]
  );
  assert.deepEqual(next.rendered[0].prior, saved.record);
});

test('should keep carried entries as written and check only new entries against the new messages', async () => {
  const first = fixture([complete()], {}, { snapshot: snapshot(1, 1, [1]) });
  const saved = await first.run();
  assert.ok(saved.status === 'written');
  assert.ok(saved.record.tainted);
  const previous = { record: saved.record, coveredThrough: saved.coveredThrough };
  const both = {
    schemaVersion: CONTINUITY_RECORD_SCHEMA_VERSION,
    entries: [...candidate(10, 1).entries, ...candidate(20, 2).entries],
  };

  // The old message is outside this snapshot, so its entry cannot be re-checked against it.
  const carried = fixture([complete(both)], {}, { snapshot: snapshot(2, 2), previous });
  const result = await carried.run();
  assert.ok(result.status === 'written');
  assert.deepEqual(result.record.entries[0], saved.record.entries[0]);
  assert.deepEqual(result.record.entries[1], {
    category: 'goal',
    claim: {
      text: 'a'.repeat(20),
      citations: [
        {
          sourceId: 'source-2',
          speaker: 'visitor',
          sequence: 2,
          startByte: 0,
          endByte: 7,
          quote: 'A goal.',
          tainted: false,
        },
      ],
      tainted: false,
    },
  });
  assert.equal(result.record.tainted, true);

  const dropped = fixture([complete(candidate(10, 2))], {}, { snapshot: snapshot(2, 2), previous });
  const kept = await dropped.run();
  assert.ok(kept.status === 'written');
  assert.equal(kept.record.tainted, true, 'the old record was written from tainted text');

  const reworded = candidate(10, 1);
  reworded.entries[0].claim.citations[0] = {
    sourceId: 'source-1',
    speaker: 'visitor',
    quote: 'goal',
    startByte: 2,
    endByte: 6,
  };
  for (const span of [snapshot(2, 2), snapshot(2)]) {
    const recited = fixture([complete(reworded)], {}, { snapshot: span, previous });
    assert.deepEqual(await recited.run(), {
      status: 'failed',
      reason: 'invalid_record',
      attempts: 1,
    });
  }
});

test('should refuse a previous record that lost its coverage point, taint, schema or entry shape', async () => {
  const saved = await fixture([complete()]).run();
  assert.ok(saved.status === 'written');
  /** @param {unknown[]} entries */
  const withEntries = (entries) => ({ record: { ...saved.record, entries }, coveredThrough: 1 });
  for (const previous of [
    { record: saved.record },
    { record: saved.record, coveredThrough: 1.5 },
    { record: { ...saved.record, tainted: undefined }, coveredThrough: 1 },
    { record: { ...saved.record, schemaVersion: 'continuity-record-v0' }, coveredThrough: 1 },
    withEntries([null]),
    withEntries([{ category: 'goal' }]),
    withEntries([{ category: 'standing_instruction' }]),
    withEntries([{ category: 'correction', prior: { citations: [] } }]),
    withEntries([{ category: 'goal', claim: { text: 'Goal', citations: [{ sourceId: 'source-1' }] } }]),
  ]) {
    const f = fixture([], {}, { snapshot: snapshot(2), previous: /** @type {any} */ (previous) });
    assert.deepEqual(await f.run(), {
      status: 'failed',
      reason: 'invalid_previous_record',
      attempts: 0,
    });
    assert.deepEqual(f.events, []);
  }
});

const chatId = 'private-synthetic-conversation';

/** @param {HistoryGroup} group Group g holds question row 2g-1 and answer row 2g. @returns {TranscriptRow[]} */
function pairedRows({ sequence, user, assistant }) {
  const base = { conversationId: chatId, visible: true, authorized: true };
  return [
    {
      ...base,
      id: 'q' + sequence,
      sequence: 2 * sequence - 1,
      role: 'user',
      lineage: { version: 1, state: 'answered', replyId: 'a' + sequence },
      parts: [{ kind: 'text', text: user, provenance: 'authored' }],
    },
    {
      ...base,
      id: 'a' + sequence,
      sequence: 2 * sequence,
      role: 'assistant',
      lineage: { version: 1, state: 'current_reply', questionId: 'q' + sequence },
      parts: [{ kind: 'text', text: assistant, provenance: 'delivered' }],
    },
  ];
}

/** @param {number} count @returns {HistoryGroup[]} */
function turns(count) {
  return Array.from({ length: count }, (_, i) => ({
    sequence: i + 1,
    user: `Goal ${i + 1}.`,
    assistant: `Noted ${i + 1}.`,
  }));
}

/**
 * A scripted writer: keep the record's oldest entry exactly as written and add the newest question.
 * @param {WriterDispatch} call
 * @returns {Promise<ProviderReply>}
 */
async function keepOldestAddNewest(call) {
  /** @type {WriterInput} */
  const input = JSON.parse(call.parts[0].text);
  const unit = input.units.at(-1);
  assert.ok(unit?.kind === 'answered');
  const { id, text } = unit.question;
  const oldest = input.prior?.entries.slice(0, 1).flatMap((entry) =>
    'claim' in entry
      ? [
          {
            category: entry.category,
            claim: {
              text: entry.claim.text,
              citations: entry.claim.citations.map(
                ({ sourceId, speaker, quote, startByte, endByte }) => ({
                  sourceId,
                  speaker,
                  quote,
                  startByte,
                  endByte,
                })
              ),
            },
          },
        ]
      : []
  );
  const quote = { sourceId: id, speaker: 'visitor', quote: text, startByte: 0, endByte: text.length };
  return complete({
    schemaVersion: CONTINUITY_RECORD_SCHEMA_VERSION,
    entries: [...(oldest ?? []), { category: 'goal', claim: { text, citations: [quote] } }],
  });
}

/**
 * A host binding over paired history. Its writer builds each record on the saved checkpoint
 * and saves only the whole groups that record covers.
 * @param {Partial<WriterPorts>} [injections]
 * @param {Partial<WriterRequest>} [overrides]
 */
function pairedChat(injections, overrides) {
  /** @type {ContinuityResult[]} */
  const results = [];
  /** @type {string | undefined} */
  let checkpointId;
  let covered = 0;
  /** @type {import('@alysium/rosemary/testing').InMemoryHost} */
  const host = createInMemoryHost(chatId, {
    async write({ history }) {
      const saved = checkpointId ? await host.checkpoints.load(chatId, checkpointId) : undefined;
      const previous =
        saved?.status === 'ready'
          ? { record: JSON.parse(saved.checkpoint.record), coveredThrough: 2 * saved.checkpoint.coveredThrough }
          : undefined;
      const rows = history.flatMap(pairedRows);
      const prepared = prepareContinuitySnapshot({
        conversationId: chatId,
        fromSequence: rows[0].sequence,
        throughSequence: rows[rows.length - 1].sequence,
        rows,
      });
      assert.ok(prepared.status === 'prepared');
      const written = await fixture(
        [],
        { generate: keepOldestAddNewest, ...injections },
        { ...overrides, snapshot: prepared.snapshot, previous }
      ).run();
      results.push(written);
      const usage = { inputTokens: 0, outputTokens: 0 };
      return written.status === 'written'
        ? {
            status: 'written',
            record: JSON.stringify(written.record),
            // Group g ends at row 2g.
            coveredThrough: Math.floor(written.coveredThrough / 2),
            usage,
          }
        : { status: 'failed', usage };
    },
  });
  return {
    host,
    results,
    get covered() {
      return covered;
    },
    get checkpointId() {
      return checkpointId;
    },
    /** @param {readonly HistoryGroup[]} history */
    async compact(history) {
      const result = await prepareMemoryCheckpoint(
        {
          conversationId: chatId,
          modelId: primary,
          expectedCoveredThrough: covered,
          history: history.filter(({ sequence }) => sequence > covered),
        },
        host
      );
      if (result.status === 'installed') {
        const loaded = await host.checkpoints.load(chatId, result.checkpointId);
        assert.ok(loaded.status === 'ready');
        covered = loaded.checkpoint.coveredThrough;
        checkpointId = result.checkpointId;
      }
      return result;
    },
  };
}

test('should keep compacting a long chat in stages, each record built on the last', async () => {
  const history = turns(30);
  const chat = pairedChat();
  /** @type {string[]} */
  const outcomes = [];
  for (let through = 5; through <= history.length; through += 5) {
    // The app compacts every five turns, and again while the record is behind.
    while (chat.covered < through) {
      const result = await chat.compact(history.slice(0, through));
      outcomes.push(`${result.status} through ${chat.covered}`);
      if (result.status !== 'installed') break;
    }
  }
  // One run writes at most three folds of one turn each.
  assert.deepEqual(outcomes, [
    'installed through 3',
    'installed through 5',
    'installed through 8',
    'installed through 10',
    'installed through 13',
    'installed through 15',
    'installed through 18',
    'installed through 20',
    'installed through 23',
    'installed through 25',
    'installed through 28',
    'installed through 30',
  ]);

  const last = chat.results.at(-1);
  assert.ok(last?.status === 'written');
  assert.equal(last.coveredThrough, 60);
  assert.deepEqual(last.record.entries, [
    {
      category: 'goal',
      claim: {
        text: 'Goal 1.',
        citations: [
          {
            sourceId: 'q1',
            speaker: 'visitor',
            sequence: 1,
            startByte: 0,
            endByte: 7,
            quote: 'Goal 1.',
            tainted: false,
          },
        ],
        tainted: false,
      },
    },
    {
      category: 'goal',
      claim: {
        text: 'Goal 30.',
        citations: [
          {
            sourceId: 'q30',
            speaker: 'visitor',
            sequence: 59,
            startByte: 0,
            endByte: 8,
            quote: 'Goal 30.',
            tainted: false,
          },
        ],
        tainted: false,
      },
    },
  ]);
});

test('should keep sending turns when compaction stops at a message too big for one fold', async () => {
  const history = turns(6);
  // Each model reads at most 2,000 tokens per fold; turn 4 alone needs 2,001.
  const chat = pairedChat(
    {
      renderPlanningInput: (units) => [
        {
          kind: 'prose',
          text: units
            .map((unit) => 'p'.repeat(unit.kind === 'answered' && unit.question.id === 'q4' ? 2_001 : 1_200))
            .join(''),
        },
      ],
    },
    { maxFolds: 8, maxAttempts: 8 }
  );
  assert.equal((await chat.compact(history)).status, 'installed');
  assert.equal(chat.covered, 3, 'the run saves the turns before it');
  assert.deepEqual(await chat.compact(history), { status: 'writer_failed' });
  assert.deepEqual(chat.results.at(-1), {
    status: 'failed',
    reason: 'fold_over_budget',
    attempts: 0,
    maxInputTokens: 2_000,
  });

  const checkpointId = chat.checkpointId;
  assert.ok(checkpointId);
  const plan = await planMemoryTurn(
    {
      conversationId: chatId,
      modelId: primary,
      mode: 'compaction',
      requiredInput: 'Answer the current question.',
      maxInputTokens: 100,
      history,
      checkpointId,
    },
    {
      estimator: {
        version: 'fixture-estimate-v1',
        estimateInputTokens: ({ history, checkpoint }) => 1 + history.length + (checkpoint ? 1 : 0),
      },
      checkpoints: chat.host.checkpoints,
    }
  );
  assert.ok(plan.status === 'ready' && plan.mode === 'compaction');
  assert.equal(plan.checkpoint.coveredThrough, 3);
  assert.deepEqual(
    plan.history.map(({ sequence }) => sequence),
    [4, 5, 6]
  );
});

test('should save nothing when a writer claims coverage outside the history it was given', async () => {
  for (const coveredThrough of [0, 3]) {
    const host = createInMemoryHost(chatId, {
      write: async () => ({
        status: 'written',
        record: 'A record.',
        coveredThrough,
        usage: { inputTokens: 1, outputTokens: 1 },
      }),
    });
    const preparation = {
      conversationId: chatId,
      modelId: primary,
      expectedCoveredThrough: 0,
      history: turns(2),
    };
    assert.deepEqual(await prepareMemoryCheckpoint(preparation, host), {
      status: 'writer_failed',
    });
  }
});

/**
 * @param {number} sequence @param {TranscriptRow['role']} role
 * @param {TranscriptRow['lineage']} lineage @param {string} text
 * @returns {TranscriptRow}
 */
function row(sequence, role, lineage, text) {
  return {
    conversationId: chatId,
    id: 'source-' + sequence,
    sequence,
    role,
    visible: true,
    authorized: true,
    lineage,
    parts: [{ kind: 'text', text, provenance: role === 'user' ? 'authored' : 'delivered' }],
  };
}

/** Two answered turns. Once regenerated, after turn 2, row 5 replaces row 2 as turn 1's reply. */
function answeredTurns(regenerated = false) {
  const rows = [
    row(1, 'user', { version: 1, state: 'answered', replyId: regenerated ? 'source-5' : 'source-2' }, 'A goal.'),
    row(2, 'assistant', {
      version: 1,
      state: regenerated ? 'superseded_reply' : 'current_reply',
      questionId: 'source-1',
    }, 'Done.'),
    row(3, 'user', { version: 1, state: 'answered', replyId: 'source-4' }, 'A goal.'),
    row(4, 'assistant', { version: 1, state: 'current_reply', questionId: 'source-3' }, 'Done.'),
    ...(regenerated
      ? [row(5, 'assistant', { version: 1, state: 'current_reply', questionId: 'source-1' }, 'Done again.')]
      : []),
  ];
  const checked = prepareContinuitySnapshot({
    conversationId: chatId,
    fromSequence: 1,
    throughSequence: rows.length,
    rows,
  });
  assert.ok(checked.status === 'prepared');
  return checked.snapshot;
}

test('should fold a regenerated reply with its question and lose no turn when a run stops early', async () => {
  const generate = keepOldestAddNewest;
  const before = fixture([], { generate }, { snapshot: answeredTurns() });
  const saved = await before.run();
  assert.ok(saved.status === 'written');
  assert.equal(saved.coveredThrough, 4);
  const regenerated = fixture([], { generate }, {
    snapshot: answeredTurns(true),
    previous: { record: saved.record, coveredThrough: saved.coveredThrough },
  });
  const after = await regenerated.run();
  assert.deepEqual(
    regenerated.rendered.map(({ units }) => units.map(unitId)),
    [['source-1>source-5']],
    'the new reply brings its question'
  );
  assert.ok(after.status === 'written');
  assert.equal(after.coveredThrough, 5);

  // One fold per run: the reply written last is folded last, so the cut never skips turn 2.
  const span = answeredTurns(true);
  const early = fixture([], { generate }, { snapshot: span, maxFolds: 1 });
  const one = await early.run();
  assert.ok(one.status === 'written');
  // The next run continues after row 4. Turn 1's reply comes after it, so turn 1 is still to fold.
  assert.equal(one.coveredThrough, 4);
  const rest = fixture([], { generate }, {
    snapshot: span,
    maxFolds: 1,
    previous: { record: one.record, coveredThrough: one.coveredThrough },
  });
  const two = await rest.run();
  assert.deepEqual(
    [...early.rendered, ...rest.rendered].map(({ units }) => units.map(unitId)),
    [['source-3>source-4'], ['source-1>source-5']]
  );
  assert.ok(two.status === 'written');
  assert.equal(two.coveredThrough, 5);
});

test('should refuse an unreportable attempt without accepting a candidate or dispatching more calls', async () => {
  const f = fixture([complete()], {
    async report() {
      throw new Error('private fixture fault');
    },
  });
  assert.deepEqual(await f.run(), {
    status: 'failed',
    reason: 'settlement_unavailable',
    attempts: 1,
  });
  assert.equal(f.dispatched.length, 1);
});

test('should re-admit a definitive no-work rejection within the two-transient-retry cap', async () => {
  const retryable = /** @type {const} */ ({
    status: 'retryable',
    usage: { status: 'known', usage: { inputTokens: 0, outputTokens: 0, providerCostUsd: 0 } },
  });
  const recovered = fixture([retryable, complete()]);
  assert.equal((await recovered.run()).status, 'written');
  assert.deepEqual(
    recovered.reserved.map(({ kind }) => kind),
    ['writer', 'transient_retry']
  );
  assert.deepEqual(
    recovered.dispatched.map(({ maxOutputTokens }) => maxOutputTokens),
    [200, 200]
  );
  assert.deepEqual(recovered.reported[0], ['attempt-1', retryable.usage]);

  const exhausted = fixture([retryable, retryable, retryable], {}, { maxAttempts: 4 });
  assert.deepEqual(await exhausted.run(), {
    status: 'failed',
    reason: 'provider_error',
    attempts: 3,
  });
  assert.deepEqual(
    exhausted.reserved.map(({ kind }) => kind),
    ['writer', 'transient_retry', 'transient_retry']
  );
});
