// Secret scrubbing for the public repo.
//
// This repo is PUBLIC. Nothing that could be a credential may reach a
// saved record, a diagnostic, a log, or a test fixture: no API keys,
// key IDs, tokens, credentials, emails, or personal info.
//
// The Axis and Allies lesson: an OpenRouter 402 error URL once embedded
// an API key ID in a game record, because the raw provider error text
// was stored verbatim. So provider-facing text is scrubbed AT THE
// SOURCE, before it is saved: buildAttemptDiagnostic scrubs the text
// preview, tool-call arguments, and dispatch error; buildGameRecord
// scrubs chat messages and fallback reasons.
//
// What gets redacted:
// - URLs: the query string (and fragment) is stripped, since provider
//   error URLs carry key IDs in the query. The host and path stay, so
//   the error is still diagnosable.
// - Key-like tokens: sk- style keys, Bearer tokens, and key/token/
//   secret assignments (key=..., api_key: "...", Authorization: ...).
// - Email addresses: a model or provider error could echo one.
// - Long opaque runs (32+ characters of base64/hex) that look like a
//   token rather than prose: replaced wholesale.
//
// The patterns are deliberately narrow: ordinary game text (resource
// names, seat numbers, short words) passes through untouched. Scrubbing
// is lossy by design: a redacted diagnostic is still diagnosable
// (step, outcome, finish reason, tokens), just without the secret.
//
// Tests use obviously fake markers (the word FAKE, short made-up
// values), never a realistic key, token, or key ID, even as a fixture.

const URL_PATTERN = /https?:\/\/[^\s"'<>]+/g;
const SK_KEY_PATTERN = /\bsk-[A-Za-z0-9_-]{8,}\b/g;
const SK_ANT_PATTERN = /\bsk-ant-[A-Za-z0-9_-]{8,}\b/g;
const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~-]{8,}/g;
const ASSIGNMENT_PATTERN =
  /\b(api[_-]?key|access[_-]?token|auth[_-]?token|secret|password|key[_-]?id)\b\s*[:=]\s*["']?[^\s"'&,;]+["']?/gi;
const AUTHORIZATION_PATTERN = /\bAuthorization\s*:\s*[^\s]+/gi;
const EMAIL_PATTERN = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const LONG_OPAQUE_PATTERN = /\b[A-Za-z0-9_-]{32,}\b/g;

function stripUrlQuery(url: string): string {
  const cut = url.search(/[?#]/);
  return cut === -1 ? url : url.slice(0, cut);
}

/** Scrub one string. Safe to call on any text, including text that
 *  needs no scrubbing: it returns the input unchanged in that case. */
export function scrubText(text: string): string {
  if (typeof text !== 'string' || text.length === 0) return text;
  let out = text.replace(URL_PATTERN, (url) => stripUrlQuery(url));
  out = out.replace(SK_KEY_PATTERN, '[redacted-key]');
  out = out.replace(SK_ANT_PATTERN, '[redacted-key]');
  out = out.replace(BEARER_PATTERN, 'Bearer [redacted-token]');
  out = out.replace(ASSIGNMENT_PATTERN, '$1=[redacted]');
  out = out.replace(AUTHORIZATION_PATTERN, 'Authorization: [redacted]');
  out = out.replace(EMAIL_PATTERN, '[redacted-email]');
  out = out.replace(LONG_OPAQUE_PATTERN, '[redacted-token]');
  return out;
}

/** Deep-scrub a JSON-ish value (tool-call arguments, record details):
 *  strings are scrubbed, arrays and plain objects are recursed, other
 *  values pass through. Returns a new value; the input is untouched. */
export function scrubValue(value: unknown): unknown {
  if (typeof value === 'string') return scrubText(value);
  if (Array.isArray(value)) return value.map((v) => scrubValue(v));
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = scrubValue(v);
    }
    return out;
  }
  return value;
}
