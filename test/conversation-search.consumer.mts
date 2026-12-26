import { MEMORY_HOST_CONTRACT_VERSION } from '@alysium/rosemary/core';
import {
  CONVERSATION_SEARCH_CONTRACT_VERSION, readConversationSearchSource, searchConversation, type ConversationSearchCandidate,
  type ConversationSearchPorts, type ConversationSearchRequest, type ConversationSearchSource,
} from '@alysium/rosemary/recall';

export const supportedVersions: readonly ['1.0.0', '1.0.0'] = [
  MEMORY_HOST_CONTRACT_VERSION,
  CONVERSATION_SEARCH_CONTRACT_VERSION,
];

const legacyCandidate: ConversationSearchCandidate = {
  conversationId: 'synthetic',
  messageId: 'original',
  speaker: 'visitor',
  sequence: 0,
  startByte: 0,
  endByte: 6,
  revision: 'first',
};

const ports: ConversationSearchPorts = {
  async searchCandidates({ conversationId }) {
    return conversationId === legacyCandidate.conversationId ? [legacyCandidate] : [];
  },
  async readSource({ conversationId, messageId, startByte, endByte, revision, maxBytes }) {
    if (
      conversationId !== legacyCandidate.conversationId ||
      messageId !== legacyCandidate.messageId ||
      revision !== legacyCandidate.revision ||
      startByte !== legacyCandidate.startByte ||
      endByte !== legacyCandidate.endByte ||
      endByte - startByte > maxBytes
    ) {
      return null;
    }
    return { ...legacyCandidate, text: 'launch' };
  },
};

export async function findFirstSource(
  request: ConversationSearchRequest
): Promise<ConversationSearchSource | null> {
  const [candidate] = await searchConversation(request, ports);
  return candidate
    ? readConversationSearchSource({ scope: request, candidate, maxBytes: 6 }, ports)
    : null;
}
