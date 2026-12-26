import { createHash } from 'node:crypto';

/** @typedef {import('@alysium/rosemary').ConversationSearchCandidate} Candidate */
/** @typedef {import('@alysium/rosemary').ConversationSearchPorts} Ports */
/** @typedef {import('@alysium/rosemary').ConversationSearchRequest} SearchRequest */
/** @typedef {import('@alysium/rosemary').ConversationSearchSource} Source */
/** @typedef {import('@alysium/rosemary').ConversationSearchSourceRequest} SourceRequest */
/** @typedef {{position: number, speaker: 'assistant' | 'visitor', text: string, conversation?: string,
 *  timeUtc?: string, session?: string, replyTo?: string, revision?: string, supersedes?: string}} Message */
/** @typedef {{message: string, bytes: [number, number], text: string}} FixturePassage */
/** @typedef {{revision?: string, replace?: [string, string], state?: 'deleted' | 'revoked' | 'read-error'}} Change */
/** @typedef {{id: string, question: string, searchCandidates: string[], sessionFilter?: string,
 *  beforeRender?: Record<string, Change | 'disabled'>, budget?: string,
 *  expected: {quotes: string[]}}} Fixture */

// Fictional exhibition planning chat. Only the host can return a fresh source.
/** @type {Record<string, Message>} */
const chat = {
  'exhibit-kickoff': { position: 1, speaker: 'visitor', text: 'Call our show Early Light.', timeUtc: '2026-03-03T08:00:00Z' },
  'acknowledged': { position: 2, speaker: 'assistant', text: 'I will use that name.' },
  'spring-anchor': { position: 3, speaker: 'visitor', text: 'Where will we hold the spring opening?' },
  'spring-reply': { position: 4, speaker: 'assistant', text: 'Étoile Gallery will host our first show on the ground floor.',
    timeUtc: '2026-03-08T09:00:00Z', session: 'spring', replyTo: 'spring-anchor' },
  'exhibit-correction': { position: 5, speaker: 'visitor', text: 'Change the title to First Light.',
    timeUtc: '2026-03-11T08:00:00Z', supersedes: 'exhibit-kickoff' },
  'relay-note': { position: 6, speaker: 'assistant', text: 'Done.' },
  'fall-anchor': { position: 7, speaker: 'visitor', text: 'Where is the second opening?' },
  'fall-reply': { position: 8, speaker: 'assistant', text: 'North Hall.', timeUtc: '2026-09-20T09:00:00Z',
    session: 'fall', replyTo: 'fall-anchor' },
  'print-count': { position: 9, speaker: 'visitor', text: 'Print five posters.' },
  'print-reply': { position: 10, speaker: 'assistant', text: 'Five posters requested.' },
  'unrelated': { position: 1, speaker: 'visitor', text: 'Use the studio.', conversation: 'a-different-show' },
};

/** @param {string} message @returns {FixturePassage} */
function whole(message) {
  const { text } = chat[message];
  return { message, text, bytes: [0, Buffer.byteLength(text)] };
}

/** @param {string} id @param {string[]} searchCandidates @param {string[]} quotes
 * @param {Partial<Fixture>} [options] @returns {Fixture} */
function scenario(id, searchCandidates, quotes, options) {
  return { id, question: 'Which venues did you suggest?', searchCandidates, expected: { quotes }, ...options };
}

/** @type {{conversation: string, messages: Record<string, Message>, passages: Record<string, FixturePassage>,
 *  recentMessages: string[], checkpointSources: string[], cases: Fixture[]}} */
export const data = {
  conversation: 'fictional-exhibition',
  messages: chat,
  passages: {
    spring: whole('spring-reply'), fall: whole('fall-reply'), relay: whole('relay-note'),
    initial: whole('exhibit-kickoff'), corrected: whole('exhibit-correction'), unrelated: whole('unrelated'),
    broken: { message: 'spring-reply', bytes: [1, 7], text: '' },
  },
  recentMessages: ['print-count', 'print-reply'],
  checkpointSources: ['exhibit-correction'],
  cases: [
    scenario('old-event-outside-memory', ['spring', 'fall'], ['spring']),
    scenario('return-both-with-separate-citations', ['spring', 'fall'], ['spring', 'fall']),
    scenario('explicit-session', ['spring', 'fall'], ['fall'], { sessionFilter: 'fall' }),
    scenario('unknown-session', ['spring', 'fall'], [], { sessionFilter: 'winter' }),
    scenario('optional-metadata-absent', ['relay'], ['relay']),
    scenario('historical-statement', ['initial', 'corrected'], ['initial'], { question: 'What was the first title?' }),
    scenario('current-correction', ['initial', 'corrected'], ['corrected'], { question: 'What is the current exhibit name?' }),
    scenario('changed-bytes-keep-eligible-alternate', ['fall', 'spring'], ['spring'], {
      beforeRender: { 'fall-reply': { replace: ['North', 'South'] } },
    }),
    scenario('changed-revision-with-same-passage', ['spring'], [], { beforeRender: { 'spring-reply': { revision: 'v2' } } }),
    scenario('deleted-after-search', ['spring'], [], { beforeRender: { 'spring-reply': { state: 'deleted' } } }),
    scenario('access-revoked-after-search', ['spring'], [], { beforeRender: { 'spring-reply': { state: 'revoked' } } }),
    scenario('history-disabled-after-search', ['spring'], [], { beforeRender: { conversationHistory: 'disabled' } }),
    scenario('source-read-fails', ['spring'], [], { beforeRender: { 'spring-reply': { state: 'read-error' } } }),
    scenario('span-splits-utf8', ['broken'], []),
    scenario('outside-this-chat', ['unrelated'], []),
    scenario('exact-fit', ['spring', 'fall'], ['spring', 'fall'], { budget: 'fits-both-complete-results' }),
    scenario('no-room', ['spring', 'fall'], [], { budget: 'insufficient-for-one-complete-result' }),
  ],
};

const { messages, passages } = data;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** @param {string} text */
export function fingerprint(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** @param {string} messageId @param {Message} message @param {[number, number]} bytes @returns {Candidate} */
function reference(messageId, message, [startByte, endByte]) {
  return {
    conversationId: message.conversation ?? data.conversation,
    messageId,
    speaker: message.speaker === 'assistant' ? 'agent' : 'visitor',
    sequence: message.position,
    startByte,
    endByte,
    revision: message.revision ?? fingerprint(message.text),
    ...(message.timeUtc && { sentAt: message.timeUtc }),
    ...(message.session && { sessionId: message.session }),
    ...(message.replyTo && { replyToMessageId: message.replyTo }),
  };
}

/** @param {Fixture} fixture @param {(value: Source) => Source} [freshResponse] */
export function createHost(fixture, freshResponse = (value) => value) {
  /** @type {SearchRequest[]} */
  const searches = [];
  /** @type {SourceRequest[]} */
  const reads = [];
  /** @type {string[]} */
  const calls = [];

  /** @type {Ports} */
  const ports = {
    async searchCandidates(request) {
      calls.push('search');
      searches.push(request);
      const keys = request.query.includes('current exhibit name')
        ? fixture.searchCandidates.filter((key) => {
            const message = messages[passages[key].message];
            return message.supersedes && messages[message.supersedes];
          })
        : fixture.searchCandidates;
      return keys.map((key) => {
        const { message, bytes } = passages[key];
        return { ...reference(message, messages[message], bytes), text: 'Synthetic index preview' };
      });
    },
    async readSource(request) {
      calls.push('read');
      reads.push(request);
      const original = messages[request.messageId];
      if (!original || fixture.beforeRender?.conversationHistory === 'disabled') return null;
      const change = fixture.beforeRender?.[request.messageId];
      if (change === 'disabled') return null;
      if (change?.state === 'read-error') throw new Error('Host-only synthetic read diagnostic');
      if (change?.state) return null;

      const text = change?.replace ? original.text.replace(...change.replace) : original.text;
      const visible = Buffer.from(text, 'utf8');
      const { startByte, endByte } = request;
      if (endByte > visible.length || endByte - startByte > request.maxBytes) return null;

      const freshRevision = change?.revision ?? original.revision ?? fingerprint(text);
      const source = reference(request.messageId, { ...original, text, revision: freshRevision }, [
        startByte,
        endByte,
      ]);
      try {
        // Return the observed revision so the SDK also checks the stale-reference boundary.
        return freshResponse({
          ...source,
          text: decoder.decode(visible.subarray(startByte, endByte)),
        });
      } catch (error) {
        if (error instanceof TypeError) return null;
        throw error;
      }
    },
  };
  return { ports, searches, reads, calls };
}
