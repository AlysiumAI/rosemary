export const CONTINUITY_REDACTIONS = Object.freeze({
  credential: '[REDACTED_CREDENTIAL]',
  card: '[REDACTED_CARD]',
  signedUrl: '[REDACTED_SIGNED_URL]',
});

const SIGNING_PARAMETERS = new Set([
  'signature',
  'sig',
  'token',
  'access_token',
  'auth_token',
  'policy',
  'key-pair-id',
  'googleaccessid',
  'awsaccesskeyid',
  'expires',
]);
const SIGNED_STORAGE_PATH = /\/(?:storage\/v1\/object\/sign|signed|sign)\/./iu;
const URL_TEXT = /(?:https?:\/\/|\/\/|www\.)[^\s<>"'\x60]+/giu;
const encoder = new globalThis.TextEncoder();
const decoder = new globalThis.TextDecoder('utf-8', { ignoreBOM: true });

/** @param {string} value */
function urlCarriesAuthorization(value) {
  let url;
  try {
    const absolute = value.startsWith('//')
      ? 'https:' + value
      : /^www\./iu.test(value)
        ? 'https://' + value
        : value;
    url = new globalThis.URL(absolute.replace(/&amp;/giu, '&'));
  } catch {
    // An unparseable URL can still carry a signing parameter in its visible text.
    return /(?:[?&#]|%3f)(?:sig(?:nature)?|token|x-amz-|x-goog-)/iu.test(value);
  }

  let path = url.pathname;
  try {
    path = decodeURIComponent(path);
  } catch {
    // Keep the raw path when an unrelated percent-escape cannot be decoded.
  }
  if (url.username || url.password || SIGNED_STORAGE_PATH.test(path)) return true;
  for (const key of url.searchParams.keys()) {
    const normalized = key.toLowerCase();
    if (SIGNING_PARAMETERS.has(normalized) || /^x-(?:amz|goog|ms)-/u.test(normalized)) {
      return true;
    }
  }
  return /(?:^#|&)(?:access_token|auth_token|token|signature|sig)=/iu.test(url.hash);
}

/**
 * Redact common credential, card and signed-link forms in the exact text later cited.
 * This is a deterministic screen, not an authorization or processor policy.
 * @param {string} value
 */
export function redactContinuityText(value) {
  return decoder
    .decode(encoder.encode(value))
    .replace(URL_TEXT, (url) =>
      urlCarriesAuthorization(url) ? CONTINUITY_REDACTIONS.signedUrl : url
    )
    .replace(/\bBearer[ \t]+[a-z0-9._~+/-]{8,}={0,2}/giu, CONTINUITY_REDACTIONS.credential)
    .replace(
      /\b(?:sk-(?:proj-)?|[sr]k_(?:test|live)_|AKIA|AIza)[a-z0-9_-]{8,}\b/giu,
      CONTINUITY_REDACTIONS.credential
    )
    .replace(
      /\beyJ[a-z0-9_-]{8,}\.[a-z0-9_-]{8,}\.[a-z0-9_-]{8,}\b/giu,
      CONTINUITY_REDACTIONS.credential
    )
    .replace(
      /(\b(?:api[_-]?key|access[_-]?token|password)\s*[:=]\s*)["']?[^\s"',;]+["']?/giu,
      '$1' + CONTINUITY_REDACTIONS.credential
    )
    .replace(
      /(?<![0-9])(?<![0-9][ -])(?:[0-9][ -]?){12,18}[0-9](?![ -]?[0-9])/gu,
      CONTINUITY_REDACTIONS.card
    );
}
