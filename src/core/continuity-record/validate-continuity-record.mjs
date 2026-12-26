import { CONTINUITY_REDACTIONS, redactContinuityText } from './redact-continuity-text.mjs';

/** @typedef {import('../../ports/continuity-record.d.mts').ContinuityClaimCategory} ContinuityClaimCategory */
/** @typedef {import('../../ports/continuity-record.d.mts').ContinuityDroppedEntry} ContinuityDroppedEntry */
/** @typedef {import('../../ports/continuity-record.d.mts').ContinuityRecordRejection} ContinuityRecordRejection */
/** @typedef {import('../../ports/continuity-record.d.mts').ContinuityRecordResult} ContinuityRecordResult */
/** @typedef {import('../../ports/continuity-record.d.mts').ContinuitySnapshot} ContinuitySnapshot */
/** @typedef {import('../../ports/continuity-record.d.mts').ContinuitySource} ContinuitySource */
/** @typedef {import('../../ports/continuity-record.d.mts').VerifiedContinuityCitation} VerifiedContinuityCitation */
/** @typedef {import('../../ports/continuity-record.d.mts').VerifiedContinuityClaim} VerifiedContinuityClaim */
/** @typedef {import('../../ports/continuity-record.d.mts').VerifiedContinuityEntry} VerifiedContinuityEntry */
/** @typedef {import('../../ports/continuity-record.d.mts').VerifiedContinuityRecord} VerifiedContinuityRecord */
/** @typedef {ReadonlyMap<string, ContinuitySource>} SourceIndex */
/**
 * The saved record a candidate builds on: its citations by message, speaker and quote, and its taint.
 * @typedef {{readonly quotes: ReadonlyMap<string, readonly VerifiedContinuityCitation[]>; readonly tainted: boolean}} Carried
 */

export const CONTINUITY_RECORD_SCHEMA_VERSION = 'continuity-record-v1';

/** @type {ReadonlySet<ContinuityClaimCategory>} */
const CLAIM_CATEGORIES = new Set([
  'goal',
  'accepted_decision',
  'suggestion',
  'completed_action',
  'open_item',
  'exact_identifier',
  'third_party_fact',
]);

const encoder = new globalThis.TextEncoder();
const exactDecoder = new globalThis.TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** @type {Carried} */
const NOTHING_CARRIED = { quotes: new Map(), tainted: false };
/** A citation's fields, as a writer gives them. */
const CITATION_KEYS = ['sourceId', 'speaker', 'startByte', 'endByte', 'quote'];
/** A verified citation's fields: a writer's, with its message's sequence and taint. */
const SAVED_CITATION_KEYS = ['sourceId', 'speaker', 'sequence', 'startByte', 'endByte', 'quote', 'tainted'];
/** A verified claim's fields: a writer's, with its taint. */
const SAVED_CLAIM_KEYS = ['text', 'citations', 'tainted'];

/** @param {{readonly sourceId: unknown; readonly speaker: unknown; readonly quote: unknown}} citation */
function quoteKey({ sourceId, speaker, quote }) {
  return JSON.stringify([sourceId, speaker, quote]);
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** @param {unknown} value @returns {value is readonly unknown[]} */
function isArray(value) {
  return Array.isArray(value);
}

/**
 * @param {Record<string, unknown>} value
 * @param {readonly string[]} allowed
 */
function matchesShape(value, allowed) {
  return (
    Object.keys(value).length === allowed.length &&
    allowed.every((key) => Object.hasOwn(value, key))
  );
}

/** @param {unknown} value @returns {value is ContinuityClaimCategory} */
function isClaimCategory(value) {
  return (
    typeof value === 'string' &&
    CLAIM_CATEGORIES.has(/** @type {ContinuityClaimCategory} */ (value))
  );
}

/**
 * The text a byte range of the source holds, or null when the range isn't whole characters inside it.
 * @param {Uint8Array} bytes
 * @param {number} start
 * @param {number} end
 */
function decodeRange(bytes, start, end) {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start || end > bytes.length) return null;
  try {
    return exactDecoder.decode(bytes.subarray(start, end));
  } catch {
    // A byte range can end halfway through a Unicode character.
    return null;
  }
}

/**
 * The byte offset of the quote's occurrence in the text nearest `near`, the earlier on a tie, or -1 when it doesn't
 * occur. The text is searched as a string, whose matches are exactly its byte-exact matches, and each match's byte offset
 * is counted on from the last one's.
 * @param {string} text
 * @param {string} quote
 * @param {number} near
 */
function locateQuote(text, quote, near) {
  let found = -1;
  let characters = 0;
  let bytes = 0;
  for (let at = text.indexOf(quote); at !== -1; at = text.indexOf(quote, at + 1)) {
    bytes += encoder.encode(text.slice(characters, at)).length;
    characters = at;
    // Matches come in order, so once one is no nearer than the last, none after it is.
    if (found !== -1 && Math.abs(bytes - near) >= Math.abs(found - near)) break;
    found = bytes;
  }
  return found;
}

/**
 * A quote from one of the fold's messages, verified: at its given range, or else at its own place in the message.
 * @param {ContinuitySource} source
 * @param {unknown} speaker
 * @param {string} quote
 * @param {number} startByte
 * @param {number} endByte
 * @param {ContinuitySnapshot} snapshot
 * @returns {VerifiedContinuityCitation | null}
 */
function quoteInSource(source, speaker, quote, startByte, endByte, snapshot) {
  if (
    source.speaker !== speaker ||
    source.sequence < snapshot.fromSequence ||
    source.sequence > snapshot.throughSequence
  ) {
    return null;
  }
  const bytes = encoder.encode(source.text);
  let start = startByte;
  let end = endByte;
  // A range that doesn't hold the quote exactly is corrected to the quote's own place in the source: its byte-exact
  // occurrence nearest the given start. A quote the source doesn't hold verbatim stays invalid.
  if (decodeRange(bytes, start, end) !== quote) {
    start = locateQuote(source.text, quote, startByte);
    end = start + encoder.encode(quote).length;
    if (start === -1 || decodeRange(bytes, start, end) !== quote) return null;
  }
  return {
    sourceId: source.id,
    speaker: source.speaker,
    sequence: source.sequence,
    startByte: start,
    endByte: end,
    quote,
    tainted: source.tainted,
  };
}

/**
 * Of the saved record's citations of one quote, the one whose range starts nearest `near`, the earlier on a tie.
 * @param {readonly VerifiedContinuityCitation[]} citations
 * @param {number} near
 * @returns {VerifiedContinuityCitation | null}
 */
function nearestSaved(citations, near) {
  /** @type {VerifiedContinuityCitation | null} */
  let nearest = null;
  for (const citation of citations) {
    const distance = Math.abs(citation.startByte - near);
    if (
      nearest === null ||
      distance < Math.abs(nearest.startByte - near) ||
      (distance === Math.abs(nearest.startByte - near) && citation.startByte < nearest.startByte)
    ) {
      nearest = citation;
    }
  }
  return nearest && { ...nearest };
}

/**
 * @param {unknown} candidate
 * @param {SourceIndex} sources
 * @param {ContinuitySnapshot} snapshot
 * @param {Carried} carried
 * @returns {VerifiedContinuityCitation | null}
 */
function verifyCitation(candidate, sources, snapshot, carried) {
  if (!isObject(candidate)) return null;
  // A copy of a verified citation may keep its sequence and taint, which must then be the verified ones.
  const copied = matchesShape(candidate, SAVED_CITATION_KEYS);
  if (!copied && !matchesShape(candidate, CITATION_KEYS)) return null;
  const { sourceId, speaker, startByte, endByte, quote } = candidate;
  // Any range is checked: one that doesn't hold the quote, even an empty or reversed one, only points where to look.
  if (
    typeof sourceId !== 'string' ||
    typeof quote !== 'string' ||
    quote.trim() === '' ||
    typeof startByte !== 'number' ||
    typeof endByte !== 'number' ||
    !Number.isFinite(startByte) ||
    !Number.isFinite(endByte)
  )
    return null;

  const source = sources.get(sourceId);
  // A message an earlier fold covered isn't read again: the saved record's citations of it were verified when that
  // record was written. One naming a saved citation's message, speaker and quote takes that citation's range.
  const verified = source
    ? quoteInSource(source, speaker, quote, startByte, endByte, snapshot)
    : nearestSaved(carried.quotes.get(quoteKey({ sourceId, speaker, quote })) ?? [], startByte);
  if (!verified) return null;
  if (copied && (candidate.sequence !== verified.sequence || candidate.tainted !== verified.tainted)) return null;
  return verified;
}

/** A run of letters, digits and the code characters an identifier can hold: - _ . / : # @ $ € £ , */
const IDENTIFIER_RUN = /[\p{L}\p{M}\p{N}\-_./:#@$€£,]+/gu;

/**
 * The identifier tokens an exact identifier claim is checked by. A token is a run of letters, digits and the code
 * characters - _ . / : # @ $ € £ , less any . , or : at its end, as a sentence puts after it, that holds a digit
 * (EV-4983-W, $2,100, 10:30), has a code character other than a hyphen inside it (a@b.com, x/y, snake_case), or has a
 * hyphen inside it and no lowercase letter (BLUE-FALCON). A hyphenated word, such as visitor-supplied, isn't a token.
 * @param {string} text
 * @returns {string[]}
 */
function identifierTokens(text) {
  return (text.match(IDENTIFIER_RUN) ?? []).map((run) => run.replace(/[.,:]+$/u, '')).filter((token) => {
    // A run holds only letters, digits and code characters, so what isn't a letter or digit is a code character.
    const inside = token.replace(/^[^\p{L}\p{M}\p{N}]+|[^\p{L}\p{M}\p{N}]+$/gu, '');
    return /\p{Nd}/u.test(token) || /[^\p{L}\p{M}\p{N}-]/u.test(inside) || (inside.includes('-') && !/\p{Ll}/u.test(token));
  });
}

/** @param {string} text */
function containsDisplaySyntax(text) {
  const plain = Object.values(CONTINUITY_REDACTIONS).reduce(
    (value, placeholder) => value.replaceAll(placeholder, ''),
    text
  );
  const embeddedSyntax =
    /[<>\x60]|\[|~~~|~~[^~\r\n]+~~|\*[^*\r\n]+\*|(?:^|[^\p{L}\p{N}_])_[^_\r\n]+_(?![\p{L}\p{N}_])/u;
  const blockSyntax = /(?:^|\n)[ \t]*(?:#{1,6}|[-*+]|\d+[.)])[ \t]/u;
  const linkSyntax = /\/\/|\b(?:www\.|mailto:|data:|javascript:)/iu;
  return embeddedSyntax.test(plain) || blockSyntax.test(plain) || linkSyntax.test(plain);
}

/**
 * @param {unknown} value
 * @param {SourceIndex} sources
 * @param {ContinuitySnapshot} snapshot
 * @param {Carried} carried
 * @param {string} category its entry's category: an exact identifier's tokens are checked, and a third party's fact is
 *   always tainted
 * @returns {VerifiedContinuityClaim | ContinuityRecordRejection}
 */
function verifyClaim(value, sources, snapshot, carried, category) {
  if (!isObject(value)) return 'invalid_record';
  // A copy of a verified claim may keep its taint, which must then be the verified one: a copy never clears a taint.
  const copied = matchesShape(value, SAVED_CLAIM_KEYS);
  if (!copied && !matchesShape(value, ['text', 'citations'])) return 'invalid_record';
  const { text, citations } = value;
  if (typeof text !== 'string' || !text.trim() || !isArray(citations) || citations.length === 0) {
    return 'invalid_record';
  }

  const verified = [];
  for (const citation of citations) {
    const quote = verifyCitation(citation, sources, snapshot, carried);
    if (!quote) return 'invalid_citation';
    verified.push(quote);
  }
  if (redactContinuityText(text) !== text) return 'unverified_text';
  const verbatim = verified.some((citation) => citation.quote.includes(text));
  // Preserve links and markup only in an entirely verbatim, already-authorized passage.
  if (containsDisplaySyntax(text) && !verbatim) return 'unverified_text';
  // An exact identifier's identifiers are its quotes' own, token for token; its other words may be the writer's. A claim
  // with no identifier token is quoted whole.
  if (category === 'exact_identifier') {
    const tokens = identifierTokens(text);
    const quoted = new Set(verified.flatMap((citation) => identifierTokens(citation.quote)));
    if (tokens.length > 0 ? !tokens.every((token) => quoted.has(token)) : !verbatim) return 'unverified_text';
  }
  const tainted = category === 'third_party_fact' || verified.some((citation) => citation.tainted);
  if (copied && value.tainted !== tainted) return 'invalid_record';
  return { text, citations: verified, tainted };
}

/**
 * One candidate entry, verified, with whether it taints the record, or why it isn't valid.
 * @param {unknown} value
 * @param {SourceIndex} sources
 * @param {ContinuitySnapshot} snapshot
 * @param {Carried} carried
 * @returns {{ entry: VerifiedContinuityEntry; tainted: boolean } | ContinuityRecordRejection}
 */
function verifyEntry(value, sources, snapshot, carried) {
  if (!isObject(value)) return 'invalid_record';
  const { category } = value;

  if (category === 'standing_instruction') {
    if (!matchesShape(value, ['category', 'citation'])) return 'invalid_record';
    const citation = verifyCitation(value.citation, sources, snapshot, carried);
    if (!citation || citation.speaker !== 'visitor') return 'invalid_citation';
    if (citation.tainted) return 'tainted_instruction';
    return { entry: { category, citation }, tainted: false };
  }
  if (category === 'correction' || category === 'withdrawal') {
    // A correction or withdrawal stands or falls whole: both of its claims, in order.
    if (!matchesShape(value, ['category', 'prior', 'latest'])) return 'invalid_record';
    const prior = verifyClaim(value.prior, sources, snapshot, carried, category);
    if (typeof prior === 'string') return prior;
    const latest = verifyClaim(value.latest, sources, snapshot, carried, category);
    if (typeof latest === 'string') return latest;
    const lastPrior = prior.citations.reduce(
      (max, citation) => Math.max(max, citation.sequence),
      -Infinity
    );
    const firstLatest = latest.citations.reduce(
      (min, citation) => Math.min(min, citation.sequence),
      Infinity
    );
    if (lastPrior >= firstLatest) return 'invalid_chronology';
    return { entry: { category, prior, latest }, tainted: prior.tainted || latest.tainted };
  }
  if (!isClaimCategory(category) || !matchesShape(value, ['category', 'claim'])) {
    return 'invalid_record';
  }
  const claim = verifyClaim(value.claim, sources, snapshot, carried, category);
  if (typeof claim === 'string') return claim;
  return { entry: { category, claim }, tainted: claim.tainted };
}

/** @param {ContinuityRecordRejection} reason @returns {ContinuityRecordResult} */
function rejected(reason) {
  return { status: 'rejected', reason };
}

/**
 * Validate an untrusted candidate against the host-authorized, redacted snapshot. A candidate whose frame is valid keeps
 * its valid entries and drops the others, which the result lists; one whose every entry is invalid is rejected for the
 * first one's reason.
 * The result is inert data. Source authorization and factual qualification remain host concerns.
 * @param {unknown} candidate
 * @param {ContinuitySnapshot} snapshot
 * @returns {ContinuityRecordResult}
 */
export function validateContinuityRecord(candidate, snapshot) {
  return validate(candidate, snapshot, NOTHING_CARRIED);
}

/** @param {unknown} value @returns {value is VerifiedContinuityCitation} */
function isSavedCitation(value) {
  return (
    isObject(value) &&
    matchesShape(value, SAVED_CITATION_KEYS) &&
    typeof value.sourceId === 'string' &&
    (value.speaker === 'visitor' || value.speaker === 'agent') &&
    typeof value.quote === 'string' &&
    typeof value.tainted === 'boolean' &&
    [value.sequence, value.startByte, value.endByte].every(Number.isSafeInteger)
  );
}

/** @param {unknown} value @returns {readonly unknown[] | null} A saved claim's citations. */
function savedClaimCitations(value) {
  return isObject(value) &&
    matchesShape(value, SAVED_CLAIM_KEYS) &&
    typeof value.text === 'string' &&
    typeof value.tainted === 'boolean' &&
    isArray(value.citations)
    ? value.citations
    : null;
}

/** @param {unknown} entry @returns {readonly unknown[] | null} A saved entry's citations. */
function savedEntryCitations(entry) {
  if (!isObject(entry)) return null;
  const { category } = entry;
  if (category === 'standing_instruction') {
    return matchesShape(entry, ['category', 'citation']) ? [entry.citation] : null;
  }
  if (category === 'correction' || category === 'withdrawal') {
    if (!matchesShape(entry, ['category', 'prior', 'latest'])) return null;
    const prior = savedClaimCitations(entry.prior);
    const latest = savedClaimCitations(entry.latest);
    return prior && latest ? [...prior, ...latest] : null;
  }
  return isClaimCategory(category) && matchesShape(entry, ['category', 'claim'])
    ? savedClaimCitations(entry.claim)
    : null;
}

/**
 * Validate candidates that build on a saved record. A citation naming one of its citations' message, speaker and quote
 * takes that citation's range, verified sequence and taint, and the record's taint carries forward. Its sources are not
 * re-read.
 * @param {unknown} record
 * @returns {((candidate: unknown, snapshot: ContinuitySnapshot) => ContinuityRecordResult) | null}
 *   Null when the record isn't a saved continuity record.
 */
export function validatorCarrying(record) {
  if (
    !isObject(record) ||
    !matchesShape(record, ['schemaVersion', 'frame', 'tainted', 'entries']) ||
    record.schemaVersion !== CONTINUITY_RECORD_SCHEMA_VERSION ||
    record.frame !== 'user_data' ||
    typeof record.tainted !== 'boolean' ||
    !isArray(record.entries)
  ) {
    return null;
  }
  /** @type {Map<string, VerifiedContinuityCitation[]>} */
  const quotes = new Map();
  for (const entry of record.entries) {
    const cited = savedEntryCitations(entry);
    if (!cited || !cited.every(isSavedCitation)) return null;
    for (const citation of cited) quotes.set(quoteKey(citation), [...(quotes.get(quoteKey(citation)) ?? []), citation]);
  }
  const carried = { quotes, tainted: record.tainted };
  return (candidate, snapshot) => validate(candidate, snapshot, carried);
}

/**
 * @param {unknown} candidate
 * @param {ContinuitySnapshot} snapshot
 * @param {Carried} carried
 * @returns {ContinuityRecordResult}
 */
function validate(candidate, snapshot, carried) {
  if (
    !isObject(candidate) ||
    !matchesShape(candidate, ['schemaVersion', 'entries']) ||
    candidate.schemaVersion !== CONTINUITY_RECORD_SCHEMA_VERSION ||
    !isArray(candidate.entries)
  ) {
    return rejected('invalid_record');
  }

  const sources = new Map(snapshot.sources.map((source) => [source.id, source]));
  /** @type {VerifiedContinuityEntry[]} */
  const entries = [];
  /** @type {ContinuityDroppedEntry[]} */
  const dropped = [];
  let tainted = carried.tainted || snapshot.sources.some((source) => source.tainted);
  candidate.entries.forEach((value, index) => {
    const verified = verifyEntry(value, sources, snapshot, carried);
    if (typeof verified === 'string') {
      dropped.push({ index, reason: verified });
    } else {
      entries.push(verified.entry);
      tainted ||= verified.tainted;
    }
  });
  if (entries.length === 0 && dropped.length > 0) return rejected(dropped[0].reason);

  return {
    status: 'validated',
    record: {
      schemaVersion: CONTINUITY_RECORD_SCHEMA_VERSION,
      frame: 'user_data',
      tainted,
      entries,
    },
    ...(dropped.length > 0 && { dropped }),
  };
}
