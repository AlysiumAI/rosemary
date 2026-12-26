import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MEMORY_HOST_CONTRACT_VERSION } from '@alysium/rosemary/core';
import {
  CONVERSATION_SEARCH_CONTRACT_VERSION, readConversationSearchSource, searchConversation,
} from '@alysium/rosemary/recall';

/** @typedef {import('@alysium/rosemary/recall').ConversationSearchCandidate} Candidate */
/** @typedef {import('@alysium/rosemary/recall').ConversationSearchPorts} Ports */

const scope = { conversationId: 'synthetic-chat' };
const request = { ...scope, query: 'What did we say at launch?', limit: 8 };

/** @type {Candidate} */
const legacy = {
  ...scope,
  messageId: 'older-message',
  speaker: 'visitor',
  sequence: 0,
  startByte: 2,
  endByte: 8,
  revision: 'older-revision',
};

/** @type {Candidate} */
const dated = {
  ...legacy,
  messageId: 'launch-reply',
  speaker: 'agent',
  sequence: 14,
  sentAt: '2026-11-23T14:00:05.123456Z',
  sessionId: 'launch-session',
  replyToMessageId: 'launch-question',
  revision: 'launch-revision',
};

/** @type {Candidate} */
const correction = {
  ...dated,
  messageId: 'later-reply',
  sequence: 15,
  sentAt: '2026-11-23T14:00:05.123457Z',
  sessionId: 'later-session',
  revision: 'later-revision',
};

test('should expose a separately versioned search contract alongside the existing host v1', () => {
  assert.equal(CONVERSATION_SEARCH_CONTRACT_VERSION, '1.0.0');
  assert.equal(MEMORY_HOST_CONTRACT_VERSION, '1.0.0');
});

test('should keep ranked eligible references when a search includes older or foreign results', async () => {
  const distinctPassage = { ...dated, startByte: 8, endByte: 14 };
  const extraData = { ...dated, text: 'Synthetic indexed text', accessToken: 'synthetic-token' };
  const candidates = await searchConversation(request, {
    async searchCandidates(input) {
      assert.deepEqual(input, request);
      return [
        extraData,
        dated,
        { ...dated, conversationId: 'another-chat' },
        legacy,
        correction,
        distinctPassage,
      ];
    },
  });

  assert.deepEqual(candidates, [dated, legacy, correction, distinctPassage]);
});

test('should exclude unknown and different sessions when a session is requested', async () => {
  const filtered = { ...request, sessionId: 'launch-session' };
  const candidates = await searchConversation(filtered, {
    async searchCandidates(input) {
      assert.deepEqual(input, filtered);
      return [legacy, dated, correction];
    },
  });
  assert.deepEqual(candidates, [dated]);
});

test('should keep inclusive and exclusive UTC bounds at the precision supplied by the host', async () => {
  const bounds = {
    ...request,
    sentAtFrom: '2026-11-23T14:00:05.123456+00:00',
    sentAtBefore: '2026-11-23T14:00:05.123457Z',
  };
  const badDate = { ...legacy, sentAt: '2026-02-30T14:00:05Z' };
  const nonUtcDate = { ...dated, sentAt: '2026-11-23T09:00:05.123456-05:00' };
  const candidates = await searchConversation(bounds, {
    async searchCandidates(input) {
      assert.deepEqual(input, bounds);
      return [legacy, badDate, nonUtcDate, dated, correction];
    },
  });
  assert.deepEqual(candidates, [dated]);
  assert.deepEqual(await searchConversation(request, { searchCandidates: async () => [badDate] }), [
    legacy,
  ]);
});

test('should examine only the requested ranked prefix when a host over-returns', async () => {
  const results = [dated, { ...legacy, endByte: 1 }, correction];
  Object.defineProperty(results, 2, {
    get() {
      assert.fail('Read past the requested result limit');
    },
  });
  const candidates = await searchConversation(
    { ...request, limit: 2 },
    { searchCandidates: async () => results }
  );
  assert.deepEqual(candidates, [dated]);
});

test('should avoid a host call for invalid bounds or search limits', async () => {
  for (const invalid of [
    { ...request, limit: 0 },
    { ...request, limit: Number.POSITIVE_INFINITY },
    { ...request, query: ' ' },
    { ...request, sentAtFrom: '2026-11-23' },
    { ...request, sentAtBefore: '2026-11-23T14:00:05Z\n' },
    { ...request, sentAtFrom: '2026-11-24T00:00:00Z', sentAtBefore: '2026-11-23T00:00:00Z' },
    { ...request, sessionId: '' },
  ]) {
    let calls = 0;
    const results = await searchConversation(invalid, {
      async searchCandidates() {
        calls++;
        return [];
      },
    });
    assert.deepEqual(results, []);
    assert.equal(calls, 0);
  }
});

test('should return both scoped passages exactly as supplied by fresh history reads', async () => {
  const launchText = 'é!\r\n?';
  const olderText = '東京';
  /** @type {Ports} */
  const ports = {
    searchCandidates: async () => [dated, legacy],
    async readSource(input) {
      const current = input.messageId === dated.messageId ? dated : legacy;
      const { conversationId, messageId, startByte, endByte, revision } = current;
      assert.deepEqual(input, {
        conversationId,
        messageId,
        startByte,
        endByte,
        revision,
        maxBytes: 6,
      });
      return { ...current, text: current === dated ? launchText : olderText };
    },
  };
  const candidates = await searchConversation(request, ports);
  const sources = await Promise.all(
    candidates.map((candidate) =>
      readConversationSearchSource({ scope, candidate, maxBytes: 6 }, ports)
    )
  );
  assert.deepEqual(sources, [
    { ...dated, text: launchText },
    { ...legacy, text: olderText },
  ]);
});

test('should stop before source I/O when the candidate is foreign or its passage exceeds budget', async () => {
  let calls = 0;
  const ports = {
    async readSource() {
      calls++;
      return null;
    },
  };
  const candidate = { ...legacy, conversationId: 'foreign-chat' };
  assert.equal(await readConversationSearchSource({ scope, candidate, maxBytes: 6 }, ports), null);
  assert.equal(
    await readConversationSearchSource({ scope, candidate: dated, maxBytes: 5 }, ports),
    null
  );
  assert.equal(calls, 0);
});

test('should return no text for unavailable, changed, wrong-scope or invalid fresh reads', async () => {
  const indexedSource = { ...dated, text: 'é!\r\n?' };
  const read = {
    scope: {
      ...scope,
      sessionId: dated.sessionId,
      sentAtFrom: '2026-11-23T14:00:05.123456Z',
      sentAtBefore: '2026-11-23T14:00:05.123457Z',
    },
    candidate: dated,
    maxBytes: 6,
  };
  const incompatibleSources = [
    null,
    { ...indexedSource, revision: 'changed-revision' },
    { ...indexedSource, conversationId: 'foreign-chat' },
    { ...indexedSource, messageId: 'another-message' },
    { ...indexedSource, speaker: legacy.speaker },
    { ...indexedSource, sequence: dated.sequence + 1 },
    { ...indexedSource, sessionId: correction.sessionId },
    { ...indexedSource, sentAt: undefined },
    { ...indexedSource, sentAt: correction.sentAt },
    { ...indexedSource, startByte: 1, endByte: 7 },
    { ...indexedSource, text: '1234' },
    { ...indexedSource, text: 'éééé' },
    { ...indexedSource, text: '\ud800123' },
  ];
  for (const result of incompatibleSources) {
    assert.equal(
      await readConversationSearchSource(read, { readSource: async () => result }),
      null
    );
  }
  assert.equal(
    await readConversationSearchSource(read, {
      async readSource() {
        throw new Error('Synthetic storage failure');
      },
    }),
    null
  );
});

test('should ask the host again when history authority is revoked after search', async () => {
  const source = { ...legacy, text: 'launch' };
  let historyAllowed = true;
  let reads = 0;
  /** @type {Ports} */
  const ports = {
    searchCandidates: async () => (historyAllowed ? [legacy] : []),
    async readSource() {
      reads++;
      return historyAllowed ? source : null;
    },
  };
  const [candidate] = await searchConversation(request, ports);
  const read = { scope, candidate, maxBytes: 6 };
  assert.deepEqual(await readConversationSearchSource(read, ports), source);
  historyAllowed = false;
  assert.equal(await readConversationSearchSource(read, ports), null);
  assert.deepEqual(await searchConversation(request, ports), []);
  assert.equal(reads, 2);
});
