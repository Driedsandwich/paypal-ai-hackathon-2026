/**
 * What the page says about PayPal and real money, from /api/health. "Sandbox" and "no real
 * money" are said only when the server answered sandbox; an environment this page does not
 * know is treated as one that may be real.
 */
export interface PayPalState {
  configured: boolean;
  env: string | null;
  offline: boolean;
}

/** Header chip and footer, e.g. "PayPal sandbox". */
export function paypalChip(p: PayPalState): string {
  if (!p.configured) return "PayPal not connected";
  if (p.env === "sandbox") return "PayPal sandbox";
  return p.env === "live" ? "PayPal live" : "PayPal (environment unknown)";
}

/** The part of the notice line that says whether real money can move. */
export function paypalNotice(p: PayPalState): string {
  if (p.offline) return "offline: PayPal is simulated";
  if (!p.configured) return "PayPal is not connected";
  if (p.env === "sandbox") return "PayPal sandbox, no real money";
  if (p.env === "live") return "LIVE PayPal: approved actions move real money";
  return "PayPal environment unknown: approved actions may be real";
}

/** Where an approved action lands, for sentences such as "Creates the invoices in …". */
export function paypalPlace(p: PayPalState): string {
  if (p.offline) return "the PayPal simulation";
  if (p.env === "sandbox") return "the PayPal sandbox";
  return p.env === "live" ? "the live PayPal account" : "PayPal";
}
