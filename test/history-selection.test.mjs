import assert from 'node:assert/strict';
import { test } from 'node:test';
import { selectMemoryHistory } from '@alysium/rosemary/core';

/** @typedef {{ id: string, sizeBytes: number }} Attachment */
/** @typedef {{ text: string, cost: number, attachments: readonly Attachment[] }} Content */
/** @typedef {import('@alysium/rosemary/core').MemoryHistoryMessage<Content>} HistoryMessage */
/** @typedef {import('@alysium/rosemary/core').MemoryHistoryRow<Content>} HistoryRow */
/** @typedef {import('@alysium/rosemary/core').MemoryHistoryRequest<number, Content>} Request */
/** @typedef {import('@alysium/rosemary/core').MemoryHistoryPorts<number, Content, string, string>} Ports */

const MiB = 1024 * 1024;

/** @param {number} sequence @param {HistoryMessage['role']} [role] @param {Partial<Content>} [options] @returns {HistoryMessage} */
function message(sequence, role = sequence % 2 ? 'user' : 'assistant', options = {}) {
  return {
    id: 'row-' + sequence,
    sequence,
    role,
    content: { text: 'row ' + sequence, cost: 1, attachments: [], ...options },
    serializedBytes: 2,
  };
}

/** @param {number} sequence @param {Partial<Content>} [options] */
function current(sequence, options = {}) {
  return { ...message(sequence, 'user', options), role: /** @type {const} */ ('user') };
}

/** @param {ReturnType<typeof current>} turn @param {Partial<Request>} [overrides] @returns {Request} */
function request(turn, overrides = {}) {
  return {
    anchor: {
      conversationId: 'authorized-fixture',
      throughSequence: turn.sequence,
      admittedMessageId: turn.id,
    },
    current: turn,
    required: 3,
    budget: {
      tightest: { ceiling: 80_000, textFactors: { prose: 1, structured: 1, code: 1 } },
      models: [
        {
          modelId: 'host/unpriced',
          ceilingState: 'verified',
          calibrationFamily: 'host-family',
          priceStep: { state: 'none_published' },
        },
      ],
      conservativeFallbackCeiling: null,
      outputReserve: 6,
      toolResultReserve: 2,
    },
    limits: { pageSize: 200, blockSize: 4, attachmentBytes: 25 * MiB },
    ...overrides,
  };
}

/** @param {readonly HistoryRow[]} stored @param {number} [failureAt] */
function inMemory(stored, failureAt) {
  /** @type {import('@alysium/rosemary/core').MemoryHistoryPageRequest[]} */
  const reads = [];
  /** @type {string[][]} */
  const builds = [];
  /** @type {Ports} */
  const ports = {
    readPage: async (input) => {
      const { anchor, beforeSequence, limit } = input;
      reads.push(input);
      if (reads.length === failureAt || anchor.conversationId !== 'authorized-fixture') {
        return { status: 'unavailable' };
      }
      const fenced = stored
        .filter(
          (row) =>
            row.sequence <= anchor.throughSequence &&
            (beforeSequence === null || row.sequence < beforeSequence)
        )
        .sort((left, right) => right.sequence - left.sequence);
      const rows = fenced.slice(0, limit);
      return {
        status: 'ready',
        rows,
        nextBeforeSequence: fenced.length > limit ? (rows.at(-1)?.sequence ?? null) : null,
      };
    },
    estimator: {
      version: 'fixture-history-v1',
      estimateInput: ({ required, messages }) => ({
        estimatorVersion: 'fixture-history-v1',
        estimate: messages.reduce(
          (total, row) => total + row.content.cost + row.content.attachments.length * 2,
          required
        ),
      }),
    },
    materialize: async ({ messages, maxAttachmentBytes }) => {
      builds.push(messages.map(({ id }) => id));
      /** @type {import('@alysium/rosemary/core').MemoryHistoryAttachment<string>[]} */
      const attachments = [];
      let remaining = maxAttachmentBytes;
      for (let messageIndex = messages.length - 1; messageIndex >= 0; messageIndex -= 1) {
        const row = messages[messageIndex];
        for (const attachment of row.content.attachments) {
          if (attachment.sizeBytes > remaining) continue;
          remaining -= attachment.sizeBytes;
          attachments.push({
            ...attachment,
            messageId: row.id,
            messageIndex,
            reference: attachment.id,
          });
        }
      }
      return {
        status: 'ready',
        messages: messages.map(
          ({ content }, index) =>
            content.text ||
            (content.attachments.length && !attachments.some((ref) => ref.messageIndex === index)
              ? '[attachment]'
              : '')
        ),
        attachments,
      };
    },
  };
  return { ports, reads, builds };
}

/** @param {number} end */
function historyThrough(end) {
  return Array.from({ length: end - 1 }, (_, index) => message(index + 1)).concat(current(end));
}

test('should replay an intact unpriced host window, exclude tool activity, and keep current once', async () => {
  const turn = current(5);
  const fixture = inMemory([
    message(1, 'system'),
    message(2, 'assistant'),
    { id: 'tool', role: 'tool_activity', sequence: 3 },
    message(4, 'user'),
    turn,
  ]);
  const selected = await selectMemoryHistory(request(turn), fixture.ports);

  assert.ok(selected.status === 'selected');
  assert.equal(selected.state, 'intact');
  assert.equal(selected.certainty, 'estimated');
  assert.equal(selected.included, 3);
  assert.equal(selected.omitted, 0);
  assert.equal(selected.budget.basis.priceStepThreshold, null);
  assert.deepEqual(
    selected.rows.map(({ id }) => id),
    ['row-1', 'row-2', 'row-4', 'row-5']
  );
  assert.deepEqual(fixture.builds, [['row-1', 'row-2', 'row-4', 'row-5']]);
});

test('should preserve legacy rows when only the route reach limits the in-budget window', async () => {
  const turn = current(4);
  const fixture = inMemory([message(1), message(2, 'system'), message(3, 'assistant'), turn]);
  const input = request(turn);
  const selected = await selectMemoryHistory(
    { ...input, limits: { ...input.limits, routeReachRows: 3 } },
    fixture.ports
  );

  assert.ok(selected.status === 'selected');
  assert.equal(selected.state, 'policy_limited');
  assert.equal(selected.omitted, null);
  assert.deepEqual(
    selected.rows.map(({ role }) => role),
    ['system', 'assistant', 'user']
  );
  assert.equal(fixture.reads[0].limit, 3);
});

test('should bound chronological replay to a user opening and exclude legacy system rows', async () => {
  const turn = current(10);
  const stored = historyThrough(10);
  stored[7] = message(8, 'system', { cost: 50 });
  const input = request(turn);
  const selected = await selectMemoryHistory(
    {
      ...input,
      budget: { ...input.budget, tightest: { ...input.budget.tightest, ceiling: 18 } },
      limits: { ...input.limits, blockSize: 2 },
    },
    inMemory(stored).ports
  );

  assert.ok(selected.status === 'selected');
  assert.equal(selected.state, 'budget_limited');
  assert.equal(selected.rows[0].role, 'user');
  assert.ok(selected.rows.every(({ role }) => role !== 'system'));
  assert.deepEqual(
    selected.rows.map(({ sequence }) => sequence),
    [3, 4, 5, 6, 7, 9, 10]
  );
  assert.equal(selected.omitted, 3);
});

test('should keep the block opening stable until another block must be evicted', async () => {
  const openings = [];
  for (const sequence of [13, 15, 17]) {
    const input = request(current(sequence));
    const selected = await selectMemoryHistory(
      {
        ...input,
        budget: { ...input.budget, tightest: { ...input.budget.tightest, ceiling: 18 } },
      },
      inMemory(historyThrough(sequence)).ports
    );
    assert.ok(selected.status === 'selected');
    assert.equal(selected.state, 'budget_limited');
    openings.push(selected.rows[0].sequence);
  }
  assert.deepEqual(openings, [9, 9, 13]);
});

test('should exhaust more than 1,001 prior rows across keyset pages', async () => {
  const fixture = inMemory(historyThrough(1_202));
  const selected = await selectMemoryHistory(request(current(1_202)), fixture.ports);

  assert.ok(selected.status === 'selected');
  assert.equal(selected.state, 'intact');
  assert.equal(selected.included, 1_201);
  assert.equal(selected.omitted, 0);
  assert.deepEqual(
    fixture.reads.slice(0, 2).map(({ beforeSequence }) => beforeSequence),
    [null, 1_003]
  );
  assert.equal(fixture.builds.length, 1);
});

test('should stop at 5,000 raw reads and report an unknown omitted count', async () => {
  const fixture = inMemory(historyThrough(5_103));
  const selected = await selectMemoryHistory(request(current(5_103)), fixture.ports);

  assert.ok(selected.status === 'selected');
  assert.equal(selected.state, 'scan_limited');
  assert.equal(selected.omitted, null);
  assert.equal(
    fixture.reads.reduce((total, { limit }) => total + limit, 0),
    5_000
  );
  assert.equal(selected.rows[0].role, 'user');
  assert.equal(selected.rows.at(-1)?.sequence, 5_103);
});

test('should report unavailable on a later page failure without materializing a partial window', async () => {
  const fixture = inMemory(historyThrough(401), 2);
  const result = await selectMemoryHistory(request(current(401)), fixture.ports);

  assert.deepEqual(result, {
    status: 'unavailable',
    state: 'unavailable',
    certainty: 'unavailable',
    included: 0,
    omitted: null,
    estimatorVersion: 'fixture-history-v1',
  });
  assert.equal(fixture.reads.length, 2);
  assert.deepEqual(fixture.builds, []);
});

test('should keep overlapping sends beyond persisted and pre-save anchors out of replay', async () => {
  const admitted = current(5);
  const stored = [...historyThrough(5), message(6), current(7)];
  const persisted = await selectMemoryHistory(request(admitted), inMemory(stored).ports);
  assert.ok(persisted.status === 'selected');
  assert.deepEqual(
    persisted.rows.map(({ sequence }) => sequence),
    [1, 2, 3, 4, 5]
  );

  const draft = current(8);
  const preSave = await selectMemoryHistory(
    request(draft, {
      anchor: { conversationId: 'authorized-fixture', throughSequence: 4 },
    }),
    inMemory(stored).ports
  );
  assert.ok(preSave.status === 'selected');
  assert.deepEqual(
    preSave.rows.map(({ sequence }) => sequence),
    [1, 2, 3, 4, 8]
  );
});

test('should fail closed when an authorized reader loses the admitted row or returns a non-progressing cursor', async () => {
  const turn = current(5);
  const fixture = inMemory([message(3), message(4), turn]);
  for (const readPage of [
    /** @type {Ports['readPage']} */ (
      async () => ({ status: 'ready', rows: [message(4)], nextBeforeSequence: null })
    ),
    /** @type {Ports['readPage']} */ (
      async () => ({ status: 'ready', rows: [turn, message(4)], nextBeforeSequence: 5 })
    ),
  ]) {
    const result = await selectMemoryHistory(request(turn), { ...fixture.ports, readPage });
    assert.equal(result.status, 'unavailable');
  }
  assert.deepEqual(fixture.builds, []);
});

test('should bound compatibility rows and bytes as scan limits', async () => {
  const turn = current(7);
  const input = request(turn);
  for (const compatibility of [{ compatibilityRows: 3 }, { compatibilityBytes: 6 }]) {
    const selected = await selectMemoryHistory(
      {
        ...input,
        limits: { ...input.limits, ...compatibility, blockSize: 1 },
      },
      inMemory(historyThrough(7)).ports
    );
    assert.ok(selected.status === 'selected');
    assert.equal(selected.state, 'scan_limited');
    assert.deepEqual(
      selected.rows.map(({ sequence }) => sequence),
      [5, 6, 7]
    );
    assert.equal(selected.omitted, 'compatibilityBytes' in compatibility ? 4 : null);
  }
});

test('should materialize only selected rows and preserve current attachments under the host byte cap', async () => {
  const turn = current(5, { attachments: [{ id: 'current-file', sizeBytes: 10 * MiB }] });
  const stored = [
    message(1, 'user', { cost: 100, attachments: [{ id: 'evicted-image', sizeBytes: MiB }] }),
    message(2, 'assistant'),
    message(3, 'user', { text: '', attachments: [{ id: 'old-file', sizeBytes: 20 * MiB }] }),
    message(4, 'assistant'),
    turn,
  ];
  const fixture = inMemory(stored);
  const input = request(turn, { requiredCurrentAttachmentIds: ['current-file'] });
  const selected = await selectMemoryHistory(
    {
      ...input,
      budget: { ...input.budget, tightest: { ...input.budget.tightest, ceiling: 23 } },
      limits: { ...input.limits, blockSize: 2 },
    },
    fixture.ports
  );

  assert.ok(selected.status === 'selected');
  assert.deepEqual(fixture.builds, [['row-3', 'row-4', 'row-5']]);
  assert.deepEqual(selected.messages, ['[attachment]', 'row 4', 'row 5']);
  assert.deepEqual(
    selected.attachments.map(({ id, messageId, messageIndex, sizeBytes }) => ({
      id,
      messageId,
      messageIndex,
      sizeBytes,
    })),
    [{ id: 'current-file', messageId: 'row-5', messageIndex: 2, sizeBytes: 10 * MiB }]
  );
});

test('should reject missing required attachments, invalid ref ownership, and excess materialized bytes', async () => {
  const turn = current(1);
  const input = request(turn, { requiredCurrentAttachmentIds: ['required'] });
  const fixture = inMemory([turn]);
  const valid = {
    id: 'required',
    messageId: turn.id,
    messageIndex: 0,
    sizeBytes: MiB,
    reference: 'required',
  };
  const badReferences = [
    [],
    [{ ...valid, messageIndex: 1 }],
    [{ ...valid, messageId: 'evicted-row' }],
    [{ ...valid, sizeBytes: 26 * MiB }],
  ];
  for (const attachments of badReferences) {
    const result = await selectMemoryHistory(input, {
      ...fixture.ports,
      materialize: async () => ({ status: 'ready', messages: ['row 1'], attachments }),
    });
    assert.equal(result.status, 'unavailable');
  }
});

test('should pass through required-input overflow before paging or materializing', async () => {
  const turn = current(5, { cost: 50 });
  const input = request(turn);
  const fixture = inMemory([turn]);
  const result = await selectMemoryHistory(
    {
      ...input,
      budget: { ...input.budget, tightest: { ...input.budget.tightest, ceiling: 40 } },
    },
    fixture.ports
  );

  assert.ok(result.status === 'refused');
  assert.equal(result.reason, 'required_input_overflow');
  assert.deepEqual(fixture.reads, []);
  assert.deepEqual(fixture.builds, []);
});

test('should stop reading on the first budget cut and keep the older omitted count unknown', async () => {
  const turn = current(51);
  const input = request(turn);
  const fixture = inMemory(historyThrough(51));
  const selected = await selectMemoryHistory(
    {
      ...input,
      budget: { ...input.budget, tightest: { ...input.budget.tightest, ceiling: 18 } },
      limits: { ...input.limits, pageSize: 12 },
    },
    fixture.ports
  );

  assert.ok(selected.status === 'selected');
  assert.equal(selected.state, 'budget_limited');
  assert.equal(selected.omitted, null);
  assert.equal(fixture.reads.length, 1);
  assert.deepEqual(
    selected.rows.map(({ sequence }) => sequence),
    [45, 46, 47, 48, 49, 50, 51]
  );
});

test('should reserve the host minimum first-search group before admitting history', async () => {
  const turn = current(13);
  const stored = historyThrough(13);
  const input = request(turn);
  const baseBudget = {
    ...input.budget,
    tightest: { ...input.budget.tightest, ceiling: 26 },
  };
  const optional = await selectMemoryHistory(
    { ...input, budget: baseBudget },
    inMemory(stored).ports
  );
  const minimumSearchGroupTokens = 7;
  const forced = await selectMemoryHistory(
    {
      ...input,
      budget: {
        ...baseBudget,
        toolResultReserve: baseBudget.toolResultReserve + minimumSearchGroupTokens,
      },
    },
    inMemory(stored).ports
  );

  assert.ok(optional.status === 'selected');
  assert.equal(optional.state, 'intact');
  assert.ok(forced.status === 'selected');
  assert.equal(forced.state, 'budget_limited');
  assert.equal(forced.budget.basis.toolResultReserve, 9);
  assert.equal(forced.budget.basis.outputReserve, 6);
  assert.deepEqual(
    forced.rows.map(({ sequence }) => sequence),
    [9, 10, 11, 12, 13]
  );
  assert.deepEqual(forced.rows.at(-1), turn);
});

test('should refuse an empty history when mandatory search leaves too little room for current input', async () => {
  const turn = current(1, { cost: 10 });
  const input = request(turn);
  const fixture = inMemory([turn]);
  const budget = {
    ...input.budget,
    tightest: { ...input.budget.tightest, ceiling: 22 },
  };
  const optional = await selectMemoryHistory({ ...input, budget }, inMemory([turn]).ports);
  assert.ok(optional.status === 'selected');
  assert.equal(optional.included, 0);

  const minimumSearchGroupTokens = 7;
  const refused = await selectMemoryHistory(
    {
      ...input,
      budget: { ...budget, toolResultReserve: budget.toolResultReserve + minimumSearchGroupTokens },
    },
    fixture.ports
  );

  assert.ok(refused.status === 'refused');
  assert.equal(refused.reason, 'required_input_overflow');
  assert.deepEqual(fixture.reads, []);
  assert.deepEqual(fixture.builds, []);
});

test('should leave an already-saved current row for the host when final assembly overflows', async () => {
  const turn = current(3, {
    text: 'Saved while the previous model budget still applied',
    cost: 25,
  });
  const saved = [message(1), message(2), { ...turn, closure: null }];
  const beforeAssembly = structuredClone(saved);
  const input = request(turn);
  const smallerBudget = {
    ...input.budget,
    tightest: { ...input.budget.tightest, ceiling: 35 },
  };
  const fixture = inMemory(saved);
  const refused = await selectMemoryHistory({ ...input, budget: smallerBudget }, fixture.ports);

  assert.ok(refused.status === 'refused');
  assert.equal(refused.reason, 'required_input_overflow');
  assert.deepEqual(saved, beforeAssembly);
  assert.deepEqual(fixture.reads, []);
  assert.deepEqual(fixture.builds, []);
});

test('should replay both stored user rows when the retry supersedes the first', async () => {
  const original = { ...message(1, 'user', { text: 'Original question' }), closure: 'rejected' };
  const retry = { ...current(2, { text: 'Try again' }), supersedesMessageId: original.id };
  const fixture = inMemory([original, retry]);
  const selected = await selectMemoryHistory(request(retry), fixture.ports);

  assert.ok(selected.status === 'selected');
  assert.equal(selected.state, 'intact');
  assert.deepEqual(
    selected.rows.map(({ id }) => id),
    [original.id, retry.id]
  );
  assert.deepEqual(selected.messages, ['Original question', 'Try again']);
});
