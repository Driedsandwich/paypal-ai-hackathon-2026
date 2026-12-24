// Guardrail for dispute texts: the model must not state facts that are not in its inputs.
// We look for concrete, checkable tokens (dates, money amounts, tracking numbers and
// PayPal-style ids) in the generated text and flag any that do not appear in the inputs.

const PATTERNS: RegExp[] = [
  /\b\d{4}-\d{2}-\d{2}\b/g, // ISO dates
  /\b\d{1,3}(?:,\d{3})*\.\d{2}\b|\b\d+\.\d{2}\b/g, // money amounts
  /\b[A-Z]{2}\d{9}[A-Z]{2}\b/g, // UPU tracking numbers (Japan Post EMS etc.)
  /\b(?:PP-[A-Z0-9-]{4,}|INV2-[A-Z0-9-]{4,}|[A-Z0-9]{17})\b/g, // dispute, invoice, transaction ids
];

/** Drops thousands separators only: "1,234.50" becomes "1234.50", a list "10.00,20.00" stays as it is. */
function normalize(s: string): string {
  return s.replace(/(?<![\d.])\d{1,3}(?:,\d{3})+(?!\d)/g, (m) => m.replace(/,/g, ""));
}

/** True when `token` stands on its own in `haystack`, not as a piece of a longer number or id ("0.00" in "10.00"). */
function occurs(haystack: string, token: string): boolean {
  const literal = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const [before, after] = /^\d[\d.-]*$/.test(token)
    ? ["(?<!\\d|\\d\\.)", "(?!\\d|\\.\\d)"]
    : ["(?<![A-Z0-9])", /^(?:PP|INV2)-/.test(token) ? "(?!-?[A-Z0-9])" : "(?![A-Z0-9])"];
  return new RegExp(`${before}${literal}${after}`).test(haystack);
}

/** Returns tokens in `text` that do not occur anywhere in `inputs` (stringified). */
export function unsupportedFacts(text: string, inputs: unknown): string[] {
  const haystack = normalize(JSON.stringify(inputs));
  const found = new Set<string>();
  for (const re of PATTERNS) {
    for (const m of text.matchAll(re)) {
      const token = m[0];
      if (!occurs(haystack, normalize(token))) found.add(token);
    }
  }
  return [...found];
}
