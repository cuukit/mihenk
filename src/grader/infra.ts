/**
 * The written infra rule (docs/infra-rule.md), as code. Keep the two in step.
 *
 * An adapter's `error` claim counts as infra only when its error text carries
 * one of these signatures: the provider or the network failed, not the tool.
 */
export const PROVIDER_SIGNATURES: { name: string; re: RegExp }[] = [
  { name: 'provider overloaded', re: /\boverloaded(_error)?\b|\b529\b/i },
  { name: 'provider 5xx', re: /\b(500|502|503|504)\b.*\b(error|status|server|gateway|unavailable)\b|\b(internal server error|bad gateway|service unavailable|gateway timeout)\b|api error: 5\d\d/i },
  { name: 'rate limited', re: /\brate[ _-]?limit(ed)?\b|\b429\b|too many requests/i },
  { name: 'network', re: /\b(ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EPIPE)\b|socket hang up|network error|connection (error|reset|refused)|fetch failed/i },
  { name: 'not signed in', re: /not logged in|invalid api key|authentication_error|please run \/login|oauth token (has )?expired/i },
  { name: 'credit or quota', re: /credit balance is too low|quota exceeded|usage limit reached/i },
];

export function providerSignature(text: string | undefined): string | null {
  if (!text) return null;
  for (const s of PROVIDER_SIGNATURES) if (s.re.test(text)) return s.name;
  return null;
}
