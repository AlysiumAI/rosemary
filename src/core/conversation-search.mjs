/** @typedef {import('../ports/conversation-search.d.mts').ConversationSearchCandidate} Candidate */
/** @typedef {import('../ports/conversation-search.d.mts').ConversationSearchPorts} Ports */
/** @typedef {import('../ports/conversation-search.d.mts').ConversationSearchScope} Scope */
/** @typedef {{ scope: Scope, from?: string, before?: string }} SearchBounds */

export const CONVERSATION_SEARCH_CONTRACT_VERSION = '1.0.0';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const utcTimestamp = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(?:Z|\+00:00)$/;

/** @param {unknown} value @returns {value is string} */
function hasText(value) {
  return typeof value === 'string' && value.trim() !== '';
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** @param {unknown} value */
function utcSortKey(value) {
  if (typeof value !== 'string') return undefined;
  const match = utcTimestamp.exec(value);
  if (!match || match[0] !== value) return undefined;

  const [, seconds, fraction = ''] = match;
  const time = Date.parse(`${seconds}Z`);
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 19) !== seconds) {
    return undefined;
  }
  return `${seconds}.${fraction.padEnd(9, '0')}`;
}

/** @param {Scope} value @returns {SearchBounds | null} */
function getBounds(value) {
  if (!value || !hasText(value.conversationId)) return null;
  const { conversationId, sessionId, sentAtFrom, sentAtBefore } = value;
  const from = utcSortKey(sentAtFrom);
  const before = utcSortKey(sentAtBefore);
  if (
    (sessionId !== undefined && !hasText(sessionId)) ||
    (sentAtFrom !== undefined && !from) ||
    (sentAtBefore !== undefined && !before) ||
    (from && before && from >= before)
  ) {
    return null;
  }
  const scope = {
    conversationId,
    ...(sessionId !== undefined && { sessionId }),
    ...(sentAtFrom !== undefined && { sentAtFrom }),
    ...(sentAtBefore !== undefined && { sentAtBefore }),
  };
  return { scope, ...(from && { from }), ...(before && { before }) };
}

/** @param {unknown} value @param {SearchBounds} bounds @returns {Candidate | null} */
function projectCandidate(value, { scope, from, before }) {
  if (!isRecord(value)) return null;
  const { conversationId, messageId, speaker, sequence, startByte, endByte, revision } = value;
  if (
    conversationId !== scope.conversationId ||
    !hasText(messageId) ||
    (speaker !== 'visitor' && speaker !== 'agent') ||
    typeof sequence !== 'number' ||
    !Number.isSafeInteger(sequence) ||
    sequence < 0 ||
    typeof startByte !== 'number' ||
    !Number.isSafeInteger(startByte) ||
    startByte < 0 ||
    typeof endByte !== 'number' ||
    !Number.isSafeInteger(endByte) ||
    endByte <= startByte ||
    !hasText(revision)
  ) {
    return null;
  }

  const { sentAt, sessionId, replyToMessageId } = value;
  const sentAtKey = utcSortKey(sentAt);
  if (
    (scope.sessionId !== undefined && sessionId !== scope.sessionId) ||
    (from && (!sentAtKey || sentAtKey < from)) ||
    (before && (!sentAtKey || sentAtKey >= before))
  ) {
    return null;
  }

  return {
    conversationId,
    messageId,
    speaker,
    sequence,
    startByte,
    endByte,
    revision,
    ...(typeof sentAt === 'string' && sentAtKey && { sentAt }),
    ...(hasText(sessionId) && { sessionId }),
    ...(hasText(replyToMessageId) && { replyToMessageId }),
  };
}

/**
 * @param {import('../ports/conversation-search.d.mts').ConversationSearchRequest} request
 * @param {Pick<Ports, 'searchCandidates'>} ports
 * @returns {Promise<readonly Candidate[]>}
 */
export async function searchConversation(request, ports) {
  const bounds = getBounds(request);
  if (
    !bounds ||
    !hasText(request.query) ||
    !Number.isSafeInteger(request.limit) ||
    request.limit < 1
  ) {
    return [];
  }
  const { query, limit } = request;

  try {
    const results = await ports.searchCandidates({ ...bounds.scope, query, limit });
    if (!Array.isArray(results)) return [];
    const candidates = [];
    const seen = new Set();
    for (let index = 0; index < Math.min(results.length, limit); index++) {
      const candidate = projectCandidate(results[index], bounds);
      if (!candidate) continue;
      const key = JSON.stringify([candidate.messageId, candidate.startByte, candidate.endByte]);
      if (seen.has(key)) continue;
      seen.add(key);
      candidates.push(candidate);
    }
    return candidates;
  } catch {
    return [];
  }
}

/**
 * @param {import('../ports/conversation-search.d.mts').ConversationSearchReadRequest} request
 * @param {Pick<Ports, 'readSource'>} ports
 * @returns {Promise<import('../ports/conversation-search.d.mts').ConversationSearchSource | null>}
 */
export async function readConversationSearchSource(request, ports) {
  if (!request) return null;
  const { scope, candidate, maxBytes } = request;
  const bounds = getBounds(scope);
  if (!bounds || !Number.isSafeInteger(maxBytes) || maxBytes < 1) return null;
  const expected = projectCandidate(candidate, bounds);
  if (!expected) return null;
  const { conversationId, messageId, startByte, endByte, revision, speaker, sequence } = expected;
  const byteLength = endByte - startByte;
  if (byteLength > maxBytes) return null;

  try {
    const source = await ports.readSource({
      conversationId,
      messageId,
      startByte,
      endByte,
      revision,
      maxBytes,
    });
    const current = projectCandidate(source, bounds);
    if (
      !source ||
      !current ||
      current.messageId !== messageId ||
      current.startByte !== startByte ||
      current.endByte !== endByte ||
      current.revision !== revision ||
      current.speaker !== speaker ||
      current.sequence !== sequence
    ) {
      return null;
    }
    const { text } = source;
    if (typeof text !== 'string' || text.length > byteLength) return null;
    const bytes = encoder.encode(text);
    if (bytes.length !== byteLength || decoder.decode(bytes) !== text) return null;
    return { ...current, text };
  } catch {
    return null;
  }
}
