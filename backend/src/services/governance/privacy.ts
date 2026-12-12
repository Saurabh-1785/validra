/**
 * Validra — Local privacy minimization.
 *
 * Applied to every prompt before it leaves the backend, on both the Prune
 * gateway route and the direct Gemini route, so a fallback never weakens
 * protection. Gateway-side PII controls are defense in depth only.
 *
 * Redaction is pattern-based and conservative: it targets identifiers that
 * have no value for requirement drafting (emails, phone numbers, card and
 * account numbers, IP addresses, secrets/tokens, URL credentials).
 */

export interface RedactionResult {
  text: string;
  counts: Record<string, number>;
}

const RULES: Array<{ kind: string; re: RegExp; replace: string }> = [
  // Secrets first so their digits are not half-consumed by other rules.
  { kind: 'secret', re: /\b(?:sk|pk|rk|prune|pt_live|pt_test|ghp|gho|xox[abpr]|AKIA)[-_A-Za-z0-9]{12,}\b/g, replace: '[REDACTED_SECRET]' },
  { kind: 'secret', re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, replace: '[REDACTED_TOKEN]' },
  { kind: 'url_credentials', re: /\b([a-z][a-z0-9+.-]*:\/\/)[^\s:@/]+:[^\s@/]+@/gi, replace: '$1[REDACTED]@' },
  { kind: 'email', re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, replace: '[REDACTED_EMAIL]' },
  { kind: 'iban', re: /\b[A-Z]{2}\d{2}(?:\s?[A-Z0-9]{4}){3,7}(?:\s?[A-Z0-9]{1,4})?\b/g, replace: '[REDACTED_ACCOUNT]' },
  { kind: 'card', re: /\b(?:\d[ -]?){13,19}\b/g, replace: '[REDACTED_CARD]' },
  { kind: 'ssn', re: /\b\d{3}-\d{2}-\d{4}\b/g, replace: '[REDACTED_ID]' },
  { kind: 'ip', re: /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g, replace: '[REDACTED_IP]' },
  // Phone: international or grouped digits (7+ digits). Avoids versions like 2.4.0 and short numbers.
  { kind: 'phone', re: /(?<![\w.])(?:\+\d{1,3}[\s.-]?)?(?:\(\d{2,4}\)[\s.-]?)?\d{3,4}[\s.-]\d{3,4}(?:[\s.-]\d{2,4})?(?![\w.])/g, replace: '[REDACTED_PHONE]' },
];

export function redactPII(input: string): RedactionResult {
  const counts: Record<string, number> = {};
  let text = input;
  for (const rule of RULES) {
    text = text.replace(rule.re, (...args) => {
      counts[rule.kind] = (counts[rule.kind] ?? 0) + 1;
      // Support $1 back-reference in the replacement.
      return rule.replace.replace('$1', typeof args[1] === 'string' ? args[1] : '');
    });
  }
  return { text, counts };
}

export function totalRedactions(counts: Record<string, number>): number {
  return Object.values(counts).reduce((a, b) => a + b, 0);
}

/**
 * Neutralizes markup that untrusted text could use to break out of the
 * <customer_feedback> data block in prompts.
 */
export function neutralizeDelimiters(text: string): string {
  return text.replace(/<\/?\s*(customer_feedback|evidence|parent_artifact|reference_examples|system|instructions?)\b[^>]*>/gi, '[tag removed]');
}
