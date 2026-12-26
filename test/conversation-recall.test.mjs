import assert from 'node:assert/strict';
import { test } from 'node:test';

import { recallConversationPassages } from '@alysium/rosemary/recall';
import { createHost, data, fingerprint } from './fixtures/recall-host.mjs';

/** @typedef {import('@alysium/rosemary/recall').ConversationSearchRequest} SearchRequest */
/** @typedef {import('./fixtures/recall-host.mjs').Fixture} Fixture */

const { messages, passages } = data;
const unavailable = { status: 'unavailable' };

/** @param {readonly string[]} keys */
function expectedResponse(keys) {
  return {
    status: 'verified',
    passages: keys.map((key) => {
      const {
        message: messageId,
        bytes: [startByte, endByte],
        text,
      } = passages[key];
      const message = messages[messageId];
      return {
        text,
        citation: {
          messageId,
          speaker: message.speaker === 'assistant' ? 'agent' : 'visitor',
          sequence: message.position,
          startByte,
          endByte,
          ...(message.timeUtc && { sentAt: message.timeUtc }),
        },
      };
    }),
  };
}

/** @param {readonly string[]} keys */
function responseBytes(keys) {
  return Buffer.byteLength(JSON.stringify(expectedResponse(keys)), 'utf8');
}

/** @param {Fixture} fixture @returns {SearchRequest} */
function searchRequest(fixture) {
  const { id, question, sessionFilter } = fixture;
  const date = id === 'historical-statement' ? '2026-03-03' : '2026-03-08';
  const nextDate = id === 'historical-statement' ? '2026-03-04' : '2026-03-09';
  return {
    conversationId: data.conversation,
    query: question,
    limit: 8,
    ...(sessionFilter && { sessionId: sessionFilter }),
    ...((id === 'historical-statement' || id === 'old-event-outside-memory') && {
      sentAtFrom: `${date}T00:00:00Z`,
      sentAtBefore: `${nextDate}T00:00:00Z`,
    }),
  };
}

/** @type {Record<string, readonly string[]>} */
const expectedReads = {
  'old-event-outside-memory': ['spring-reply'],
  'return-both-with-separate-citations': ['spring-reply', 'fall-reply'],
  'explicit-session': ['fall-reply'],
  'unknown-session': [],
  'optional-metadata-absent': ['relay-note'],
  'historical-statement': ['exhibit-kickoff'],
  'current-correction': ['exhibit-correction'],
  'changed-bytes-keep-eligible-alternate': ['fall-reply', 'spring-reply'],
  'changed-revision-with-same-passage': ['spring-reply'],
  'deleted-after-search': ['spring-reply'],
  'access-revoked-after-search': ['spring-reply'],
  'history-disabled-after-search': ['spring-reply'],
  'outside-this-chat': [],
  'source-read-fails': ['spring-reply'],
  'span-splits-utf8': ['spring-reply'],
};

for (const fixture of data.cases) {
  test(`should return the verified recall outcome for ${fixture.id}`, async () => {
    const host = createHost(fixture);
    const request = searchRequest(fixture);
    const keys = fixture.expected.quotes;
    let maxResponseBytes = 1024;
    if (fixture.budget === 'fits-both-complete-results') maxResponseBytes = responseBytes(keys);
    if (fixture.budget === 'insufficient-for-one-complete-result') {
      maxResponseBytes =
        Math.min(...fixture.searchCandidates.map((key) => responseBytes([key]))) - 1;
    }

    const result = await recallConversationPassages({ ...request, maxResponseBytes }, host.ports);
    assert.deepEqual(result, keys.length ? expectedResponse(keys) : unavailable);
    assert.deepEqual(host.searches, [request]);
    assert.equal(host.calls[0], 'search');
    if (Object.hasOwn(expectedReads, fixture.id)) {
      assert.deepEqual(
        host.reads.map((read) => read.messageId),
        expectedReads[fixture.id]
      );
    }
    for (const { messageId, revision, maxBytes } of host.reads) {
      const indexedMessage = messages[messageId];
      assert.equal(revision, indexedMessage.revision ?? fingerprint(indexedMessage.text));
      assert.ok(maxBytes > 0 && maxBytes <= maxResponseBytes);
    }
    if (result.status === 'verified') {
      assert.ok(Buffer.byteLength(JSON.stringify(result), 'utf8') <= maxResponseBytes);
    }
  });
}

/** @param {string[]} searchCandidates @returns {Fixture} */
function venuesFixture(searchCandidates) {
  return {
    id: 'venues-test',
    question: 'Which venues did you suggest?',
    searchCandidates,
    expected: { quotes: [] },
  };
}

test('should use older event fixture passages outside Recent and its checkpoint', () => {
  const earliestRecent = Math.min(
    ...data.recentMessages.map((message) => messages[message].position)
  );
  const source = messages['spring-reply'];
  assert.ok(source.position < earliestRecent && !data.checkpointSources.includes('spring-reply'));
  assert.equal(source.replyTo, 'spring-anchor');
  assert.match(messages['spring-anchor'].text, /spring opening/);
});

test('should choose by host ranking, return passages in the order they were said, and omit the second complete passage when both exceed budget by one byte', async () => {
  const fixture = venuesFixture(['fall', 'spring']);
  const request = searchRequest(fixture);
  const exact = responseBytes(fixture.searchCandidates);
  const results = await recallConversationPassages(
    { ...request, maxResponseBytes: exact },
    createHost(fixture).ports
  );
  // The host ranks fall first, but spring was said first (sequence 4 before 8), so it comes first.
  assert.deepEqual(results, expectedResponse(['spring', 'fall']));
  assert.equal(Buffer.byteLength(JSON.stringify(results), 'utf8'), exact);

  const resultWithOneByteLess = await recallConversationPassages(
    { ...request, maxResponseBytes: exact - 1 },
    createHost(fixture).ports
  );
  assert.deepEqual(resultWithOneByteLess, expectedResponse(['fall']));
});

test('should continue with an alternate that fits after a larger verified passage is omitted', async () => {
  const fixture = venuesFixture(['spring', 'relay']);
  const host = createHost(fixture);
  const maxResponseBytes = responseBytes(['relay']);
  assert.ok(responseBytes(['spring']) > maxResponseBytes);
  assert.deepEqual(
    await recallConversationPassages({ ...searchRequest(fixture), maxResponseBytes }, host.ports),
    expectedResponse(['relay'])
  );
  assert.equal(host.reads.at(-1)?.messageId, 'relay-note');
});

test('should discard substituted source provenance and continue to the next eligible passage', async () => {
  const fixture = venuesFixture(['spring', 'fall']);
  const host = createHost(fixture, (value) =>
    value.messageId === 'spring-reply' ? { ...value, messageId: 'substituted-reply' } : value
  );
  assert.deepEqual(
    await recallConversationPassages(
      { ...searchRequest(fixture), maxResponseBytes: 1024 },
      host.ports
    ),
    expectedResponse(['fall'])
  );
  assert.deepEqual(
    host.reads.map((read) => read.messageId),
    ['spring-reply', 'fall-reply']
  );
});

test('should produce content-free unavailability at zero or invalid response budget', async () => {
  const fixture = venuesFixture(['spring']);
  const host = createHost(fixture);
  for (const maxResponseBytes of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.deepEqual(
      await recallConversationPassages({ ...searchRequest(fixture), maxResponseBytes }, host.ports),
      unavailable
    );
  }
  assert.deepEqual(host.reads, []);
});
