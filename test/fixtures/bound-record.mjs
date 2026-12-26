import { createHash } from 'node:crypto';

/**
 * Give a synthetic fixture its known source. Only for recorded test pairs with plain JSON messages.
 * @param {{ conversationId: string; history: readonly import('@alysium/rosemary').MemoryMessage[] }} source
 * @param {import('@alysium/rosemary').MemorySavedRecord} saved
 */
export function boundRecord({ conversationId, history }, { coveredThrough, record }) {
  const envelope = JSON.parse(record);
  const bytes = JSON.stringify([conversationId, null, JSON.stringify(history.slice(0, coveredThrough)), envelope.record]);
  envelope.historySha256 = createHash('sha256').update(bytes).digest('hex');
  return { coveredThrough, record: JSON.stringify(envelope) };
}
