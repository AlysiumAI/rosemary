import { redactContinuityText } from './continuity-record/redact-continuity-text.mjs';

/** @typedef {import('../ports/continuity-record.d.mts').VerifiedContinuityEntry} Entry */
/** @typedef {import('../ports/memory.d.mts').MemoryMessage} Message */
/** @typedef {import('../ports/continuity-record.d.mts').VerifiedContinuityCitation} Citation */

/** @param {Entry} entry @returns {readonly Citation[]} */
export function currentCitations(entry) {
  if ('citation' in entry) return [entry.citation];
  return 'claim' in entry ? entry.claim.citations : entry.latest.citations;
}

/** @param {Citation} a @param {Citation} b */
function overlaps(a, b) {
  return a.sourceId === b.sourceId && a.startByte < b.endByte && b.startByte < a.endByte;
}

/** @param {Citation} citation */
function rangeKey({ sourceId, startByte, endByte }) {
  return JSON.stringify([sourceId, startByte, endByte]);
}

/** @param {Message} message */
function userText({ role, content }) {
  if (role !== 'user') return;
  const text = Array.isArray(content) && content.length === 1 && content[0]?.type === 'text' ? content[0].text : content;
  return typeof text === 'string' ? text : undefined;
}

// Negative evidence only. A verified substring can still be inside a quote or question.
// `sources` keeps each message's redacted bytes for the call: a long paste can hold many rules.
/** @param {Citation} citation @param {readonly Message[]} history @param {Map<number, Uint8Array>} sources */
function historical(citation, history, sources) {
  const source = history[citation.sequence - 1];
  const text = source && userText(source);
  if (!text) return false;
  if (/[?？؟]\s*$/u.test(citation.quote) || /^\s*[>"“‘`']/u.test(citation.quote)) return true;
  if (!/["“‘`'?？؟]/u.test(text)) return false;
  const bytes = sources.get(citation.sequence) ?? new TextEncoder().encode(redactContinuityText(text));
  sources.set(citation.sequence, bytes);
  const decoder = new TextDecoder();
  // Only the marks right beside the quote matter, so a few bytes either side are enough.
  const before = decoder.decode(bytes.subarray(Math.max(0, citation.startByte - 256), citation.startByte));
  const after = decoder.decode(bytes.subarray(citation.endByte, citation.endByte + 256));
  return /["“‘`']\s*$/u.test(before) || /^\s*[?？؟]/u.test(after);
}

// A missed assignment needs a whole, direct user statement on both sides. Never infer
// an instruction, match by shared terms or parse a passage inside a longer message.
/** @param {Message} message */
function assignment(message) {
  const text = userText(message);
  if (!text) return;
  const match = /^(?:(?:update|correction): |final (?:answer|decision) on )?(?:the )?([\p{L}\p{N}][\p{L}\p{N} -]*?)(?: is (?:now )?|: )[$€£]?\d+(?:,\d{3})*(?:\.\d+)?%?\.?$/iu.exec(text);
  if (!match || redactContinuityText(text) !== text) return;
  return { subject: match[1].toLowerCase(), text };
}

/**
 * Recover a direct value change the writer missed. Keep the replaced citation as
 * history. The caller bounds the scan to the actual fold or the authorized turn.
 * @param {readonly Entry[]} entries @param {readonly Message[]} history @param {number} through
 * @returns {Entry[]}
 */
function missedCorrections(entries, history, through) {
  /** @type {Map<string, Extract<Entry, { latest: unknown }>>} */
  const anchors = new Map();
  for (const entry of entries) {
    if (entry.category !== 'correction' || entry.latest.tainted || entry.latest.citations.length !== 1) continue;
    const [citation] = entry.latest.citations;
    if (citation.speaker !== 'visitor' || citation.sequence < 1 || citation.sequence >= through) continue;
    const source = assignment(history[citation.sequence - 1]);
    if (!source || source.text !== citation.quote) continue;
    anchors.set(source.subject, entry);
  }
  if (!anchors.size) return [];
  /** @type {Entry[]} */
  const changes = [];
  for (let sequence = through; sequence > 0 && anchors.size; sequence--) {
    const source = assignment(history[sequence - 1]);
    const anchor = source && anchors.get(source.subject);
    if (!source || !anchor) continue;
    anchors.delete(source.subject);
    if (sequence <= anchor.latest.citations[0].sequence) continue;
    const prior = { ...anchor.latest, tainted: anchor.prior.tainted || anchor.latest.tainted,
      citations: [...anchor.prior.citations, ...anchor.latest.citations] };
    const { text } = source;
    changes.push({ category: 'correction', prior, latest: { text, tainted: false, citations: [{
      sourceId: String(sequence), sequence, speaker: 'visitor', quote: text, tainted: false,
      startByte: 0, endByte: new TextEncoder().encode(text).length,
    }] } });
  }
  return changes;
}

/**
 * Resolve every link before trimming or merging. Two revisions can both cite
 * the original rather than form a chain. Order them by source, never writer order.
 * @param {readonly Entry[]} entries @param {readonly Message[]} history @param {number} through
 */
export function resolveCorrections(entries, history, through) {
  // An assistant can update a factual note but cannot replace a user's rule or decision.
  const protectedRanges = entries.flatMap(entry =>
    entry.category === 'standing_instruction' || entry.category === 'accepted_decision' || 'latest' in entry
      ? currentCitations(entry).filter(c => c.speaker === 'visitor') : []);
  /** @type {Map<number, Uint8Array>} */
  const sources = new Map();
  const excluded = new Set(entries.filter(entry => {
    if ('citation' in entry) return historical(entry.citation, history, sources);
    if (!('prior' in entry) || !entry.prior.citations.some(c => c.speaker === 'visitor')) return false;
    const visitors = entry.latest.citations.filter(c => c.speaker === 'visitor');
    if (visitors.length) return visitors.every(c => c.tainted || historical(c, history, sources));
    return entry.prior.citations.some(c => protectedRanges.some(range => overlaps(c, range)));
  }));
  const links = entries.filter(entry => !excluded.has(entry)).filter(entry => 'prior' in entry);
  const replaced = links.flatMap(entry => entry.prior.citations);
  // Require the same specific prior range. An overlapping compound claim can
  // contain two different subjects and does not establish a common scope.
  /** @type {Map<string, number>} */
  const newest = new Map();
  for (const { prior, latest } of links) {
    if (prior.citations.length !== 1 || latest.tainted || latest.citations.some(c => c.speaker !== 'visitor')) continue;
    const key = rangeKey(prior.citations[0]);
    const sequence = latest.citations.reduce((min, c) => Math.min(min, c.sequence), Infinity);
    newest.set(key, Math.max(newest.get(key) ?? 0, sequence));
  }
  for (const { prior, latest } of links) {
    if (prior.citations.length !== 1) continue;
    const sequence = newest.get(rangeKey(prior.citations[0]));
    if (sequence && latest.citations.every(c => c.sequence < sequence)) replaced.push(...latest.citations);
  }
  /** @param {Entry} entry */
  const current = entry => !excluded.has(entry) && !currentCitations(entry).some(c => replaced.some(range => overlaps(c, range)));
  const changes = missedCorrections(links.filter(current), history, through);
  for (const entry of changes) if ('prior' in entry) replaced.push(...entry.prior.citations);
  // A rejected edit still identifies the decision the writer meant to keep.
  // Resolve that entry to the existing user evidence, never the proposed value.
  /** @param {Entry} edit @param {readonly Entry[]} retained */
  function protectedEntry(edit, retained) {
    if (!excluded.has(edit) || !('prior' in edit) || edit.prior.citations.length !== 1) return;
    const target = rangeKey(edit.prior.citations[0]);
    return retained.find(entry => (entry.category === 'correction' || entry.category === 'accepted_decision') &&
      currentCitations(entry).some(c => c.speaker === 'visitor' && rangeKey(c) === target));
  }
  return { current, changes, protectedEntry };
}

/**
 * Preserve a resolved chain or the independent part of a shared source. Other
 * one-off changes can expire when a normal rewrite leaves them out.
 * @param {readonly Entry[]} prior @param {readonly Entry[]} written
 */
export function correctionsToCarry(prior, written) {
  // Two omitted changes must not keep each other alive indefinitely. Only a
  // surviving rule or a newly written change makes a shared source relevant.
  const ranges = [...prior.filter(entry => entry.category === 'standing_instruction'), ...written]
    .flatMap(entry => 'prior' in entry ? entry.prior.citations : 'citation' in entry ? [entry.citation] : []);
  return prior.filter(entry => entry.category === 'correction' &&
    (entry.prior.citations.length > 1 || [...entry.prior.citations, ...entry.latest.citations].some(c =>
      c.speaker === 'visitor' && ranges.some(other => other.sourceId === c.sourceId && !overlaps(c, other)))));
}
