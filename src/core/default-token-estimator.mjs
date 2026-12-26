/** @typedef {import('../ports/contracts.d.mts').MemoryHistoryGroup} MemoryHistoryGroup */

// Real tokenizers average more UTF-8 bytes per token than this, so the estimate errs high (the README's "Token estimate" gives the evidence).
// shortcut: it can run low on dense text (long digit, hex or base64 runs), on images sent by URL and on tool
// definitions it never sees; an app's countTokens decides the turns near a limit instead, but sees no more of these.
export const BYTES_PER_TOKEN = 2;
// For the role and separators around each message.
const FRAMING_TOKENS = 4;

const encoder = new TextEncoder();

/** The estimate for a text of this many UTF-8 bytes. @param {number} bytes */
export const tokensForBytes = (bytes) => Math.ceil(bytes / BYTES_PER_TOKEN) + FRAMING_TOKENS;

/** @param {unknown} text */
const textTokens = (text) => (typeof text === 'string' ? tokensForBytes(encoder.encode(text).length) : NaN);

/**
 * Each group's texts and their tokens. The planner prices every longer suffix of the history, so this measures each
 * text once rather than once per suffix; a group whose texts changed is measured again.
 * @type {WeakMap<MemoryHistoryGroup, { texts: unknown[]; tokens: number }>}
 */
const measured = new WeakMap();

/** @param {MemoryHistoryGroup} group */
function groupTokens(group) {
  const texts = 'events' in group ? group.events.map(({ content }) => content) : [group.user, group.assistant];
  const last = measured.get(group);
  if (last && last.texts.length === texts.length && last.texts.every((text, index) => text === texts[index])) return last.tokens;
  const tokens = texts.reduce((sum, text) => sum + textTokens(text), 0);
  measured.set(group, { texts, tokens });
  return tokens;
}

export const defaultTokenEstimator = Object.freeze({
  version: /** @type {const} */ ('utf8-bytes-div2-v1'),
  /**
   * Each text counts its UTF-8 bytes over 2, rounded up, plus 4: the required input, a checkpoint's record and each
   * history message. The model doesn't change the estimate.
   * @template {MemoryHistoryGroup} Group
   * @param {import('../ports/contracts.d.mts').EstimatedRequest<Group>} request
   */
  estimateInputTokens({ requiredInput, history, checkpoint }) {
    const fixed = textTokens(requiredInput) + (checkpoint ? textTokens(checkpoint.record) : 0);
    return history.reduce((sum, group) => sum + groupTokens(group), fixed);
  },
});

/**
 * The estimate scaled to a count of the whole conversation: the whole conversation measures exactly the count, and each
 * part of it the same share of the count as of the estimate. Use it for a count that fits under the hard limit, where
 * the plan sends everything, or for one above the estimate, where it only drops more of the oldest messages. For a
 * count at or below the estimate that doesn't fit, plan with the estimate: scaled down, a part denser than the whole
 * would measure low.
 * @template {MemoryHistoryGroup} Group
 * @param {number} count
 * @param {import('../ports/contracts.d.mts').EstimatedRequest<Group>} conversation
 */
export function createCountedTokenEstimator(count, conversation) {
  const whole = defaultTokenEstimator.estimateInputTokens(conversation);
  return Object.freeze({
    version: /** @type {const} */ ('counted-utf8-bytes-div2-v1'),
    /** @param {import('../ports/contracts.d.mts').EstimatedRequest<Group>} request */
    estimateInputTokens: (request) => Math.ceil(defaultTokenEstimator.estimateInputTokens(request) * count / whole),
  });
}
