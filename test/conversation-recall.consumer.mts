import {
  recallConversationPassages, type ConversationRecallCitation, type ConversationRecallRequest, type ConversationRecallResult,
  type ConversationSearchCandidate, type ConversationSearchPorts,
} from '@alysium/rosemary/recall';

const text = 'Keep the café door open.\nWait outside.';
const candidate: ConversationSearchCandidate = {
  conversationId: 'rehearsal',
  messageId: 'first-instruction',
  speaker: 'agent',
  sequence: 3,
  startByte: 0,
  endByte: new TextEncoder().encode(text).length,
  revision: 'display-version-1',
  sessionId: 'host-private-session',
};

const ports: ConversationSearchPorts = {
  async searchCandidates({ conversationId, sessionId }) {
    return conversationId === candidate.conversationId && sessionId === candidate.sessionId
      ? [candidate]
      : [];
  },
  async readSource({ conversationId, messageId, revision, startByte, endByte, maxBytes }) {
    if (
      conversationId !== candidate.conversationId ||
      messageId !== candidate.messageId ||
      revision !== candidate.revision ||
      startByte !== candidate.startByte ||
      endByte !== candidate.endByte ||
      endByte - startByte > maxBytes
    ) {
      return null;
    }
    return { ...candidate, text };
  },
};

const request: ConversationRecallRequest = {
  conversationId: 'rehearsal',
  sessionId: 'host-private-session',
  query: 'What exactly did the guide say at the rehearsal?',
  limit: 2,
  maxResponseBytes: 512,
};

const result: ConversationRecallResult = await recallConversationPassages(request, ports);
if (result.status !== 'verified') throw new Error('Expected a verified answer.');
const [passage] = result.passages;
if (!passage || passage.text !== text) throw new Error('The exact passage is missing.');

const citation: ConversationRecallCitation = passage.citation;
if (
  citation.messageId !== candidate.messageId ||
  citation.sequence !== 3 ||
  citation.speaker !== 'agent'
) {
  throw new Error('The citation must identify the original message.');
}
if (citation.sentAt !== undefined || 'sessionId' in citation || 'revision' in citation) {
  throw new Error('Optional and private metadata leaked into the citation.');
}

const unavailable = await recallConversationPassages({ ...request, maxResponseBytes: 0 }, ports);
if (unavailable.status !== 'unavailable' || 'passages' in unavailable) {
  throw new Error('The unavailable result must be content-free.');
}
