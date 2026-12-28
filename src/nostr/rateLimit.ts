/** Recognize relay rate-limit errors and parse an optional retry delay from the message. */
const RATE_LIMIT_RE = /rate[\s-]?limit|too many requests|slow down|throttl|quota|try again later|429/i;

export function rateLimitRetryMs(message: string): number | null {
  if (!RATE_LIMIT_RE.test(message)) return null;
  const m = /(?:retry|try again)(?:\s+(?:after|in))?\s*:?\s*(\d+)\s*(s|sec|seconds?|m|min|minutes?)?/i.exec(message);
  if (!m) return 5000;
  const unit = (m[2] ?? 's').toLowerCase();
  const ms = Number(m[1]) * (unit.startsWith('m') ? 60_000 : 1000);
  return Math.min(120_000, Math.max(1000, ms));
}
