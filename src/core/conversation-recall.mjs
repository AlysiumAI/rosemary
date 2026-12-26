import { readConversationSearchSource, searchConversation } from './conversation-search.mjs';

/** @typedef {import('../ports/conversation-search.d.mts').ConversationRecallPassage} Passage */
/** @typedef {import('../ports/conversation-search.d.mts').ConversationRecallRequest} Request */
/** @typedef {import('../ports/conversation-search.d.mts').ConversationRecallResult} Result */
/** @typedef {import('../ports/conversation-search.d.mts').ConversationSearchPorts} Ports */

const encoder = new TextEncoder();
const verifiedEnvelopeBytes = encoder.encode(
  JSON.stringify({ status: 'verified', passages: [] })
).length;

/**
 * Read ranked matches under current host authority and return complete passages that fit, in the order they were said:
 * pieces of one message sit together, start to end, so a line from deep in a pasted document follows its heading.
 * @param {Request} request
 * @param {Ports} ports
 * @returns {Promise<Result>}
 */
export async function recallConversationPassages(request, ports) {
  const { maxResponseBytes } = request;
  if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes <= verifiedEnvelopeBytes) {
    return { status: 'unavailable' };
  }

  const candidates = await searchConversation(request, ports);
  /** @type {Passage[]} */
  const passages = [];
  let remainingBytes = maxResponseBytes - verifiedEnvelopeBytes;
  for (const candidate of candidates) {
    // Entries after the first also use a byte for the JSON array separator.
    const roomForPassage = remainingBytes - (passages.length > 0 ? 1 : 0);
    if (roomForPassage < 1) break;

    const source = await readConversationSearchSource(
      { scope: request, candidate, maxBytes: roomForPassage },
      ports
    );
    if (!source) continue;

    const { messageId, speaker, sequence, startByte, endByte, sentAt, text } = source;
    const passage = {
      text,
      citation: {
        messageId,
        speaker,
        sequence,
        startByte,
        endByte,
        ...(sentAt !== undefined && { sentAt }),
      },
    };
    const passageBytes = encoder.encode(JSON.stringify(passage)).length;
    if (passageBytes > roomForPassage) continue;

    passages.push(passage);
    remainingBytes = roomForPassage - passageBytes;
  }

  passages.sort((a, b) => a.citation.sequence - b.citation.sequence || a.citation.startByte - b.citation.startByte);
  return passages.length > 0 ? { status: 'verified', passages } : { status: 'unavailable' };
}
