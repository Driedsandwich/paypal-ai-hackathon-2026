import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { unsupportedFacts } from "../src/agent/fact-check.js";
import { EvidenceInputSchema } from "../src/agent/schemas.js";
import { Agent, amountsIn } from "../src/agent/tasks.js";
import { FakeAiProvider } from "../src/ai/fake-provider.js";
import { offlineReply } from "../src/ai/offline.js";
import { loadSettings } from "../src/config.js";
import { redactPersonalData } from "../src/privacy/redact.js";
import { FAKE_CONFIG } from "./helpers/fake-fetch.js";
import { startApp } from "./helpers/http.js";
import { paypalWith } from "./helpers/paypal.js";

describe("contact details", () => {
  it("handles every common separator", () => {
    for (const n of ["555 123 4567", "1 555 123 4567", "555 123-4567", "555\u00a0123\u00a04567", "555-123-4567"]) {
      expect(redactPersonalData(`Call ${n} anytime`), n).toBe("Call [phone removed] anytime");
    }
  });
  it("leaves other digit groups alone", () => {
    for (const t of [
      "Tracking 7712 3456 7890 and 1234 5678 9012 3456.",
      "Sizes 100 200 3000 mm",
      "Order 1005 551 2345",
      "Lots:\n555\n123\n4567",
      "Paid 1 234 567.00 JPY in 2026",
    ]) expect(redactPersonalData(t), t).toBe(t);
  });
});

describe("facts must match as whole tokens", () => {
  it("does not accept a piece of a longer number, date or id", () => {
    expect(unsupportedFacts("The fee was 0.00", { memo: "total 10.00" })).toEqual(["0.00"]);
    expect(unsupportedFacts("Paid 34.50", { amount: "1,234.50" })).toEqual(["34.50"]);
    expect(unsupportedFacts("Paid 12.34", { v: "12.345" })).toEqual(["12.34"]);
    expect(unsupportedFacts("Case PP-R-ABC", { id: "PP-R-ABC-123" })).toEqual(["PP-R-ABC"]);
  });
  it("still accepts the same fact in the shapes PayPal uses", () => {
    expect(unsupportedFacts("Paid 1,234.50 on 2026-10-16", { amount: "1234.50", date: "2026-10-16T00:00:00Z" })).toEqual([]);
    expect(unsupportedFacts("10.00 and 1234.50", { memo: "10.00,1,234.50" })).toEqual([]);
    expect(unsupportedFacts("Tracking EJ123456789JP", { url: "https://example.com/?n=EJ123456789JP&x=1" })).toEqual([]);
    expect(unsupportedFacts("It cost $80.00.", { note: "price\n80.00." })).toEqual([]);
  });
});

it("reads amounts written without a space before or after the currency", () => {
  expect(amountsIn("Pay 100USD, 100 euros or USD100")).toEqual([10000, 10000, 10000]);
  expect(amountsIn("2 pounds of tea, sent by EMS3, 100USDX")).toEqual([]);
});

describe("offline evidence rules", () => {
  const CONFIG = { fxJpyPerUsd: 150, maxOutputTokens: 1000, sellerName: "Test" } as unknown as ConstructorParameters<typeof Agent>[1];
  const run = async (seller_notes: string) =>
    (await new Agent(new FakeAiProvider([offlineReply]), CONFIG).disputeEvidencePack(EvidenceInputSchema.parse({ dispute: { dispute_id: "PP-D-1" }, seller_notes }))).recommended_action;
  it("does not recommend accepting the claim when the seller refuses a refund", async () => {
    for (const n of ["I cannot offer a refund.", "I won't refund this.", "A refund is not possible.", "No refunds.", "返金はいたしかねます", "返金できません", "返金しません"]) expect(await run(n), n).toBe("needs_seller_input");
  });
  it("still does when the seller agrees to one", async () => {
    for (const n of ["I will refund the buyer.", "The bowl did not arrive. Please refund.", "返金します", "商品が届いていないので返金してください"]) expect(await run(n), n).toBe("accept_claim");
  });
});

describe("over HTTP and git", () => {
  let close: (() => Promise<void>) | undefined;
  let dir: string | undefined;
  afterEach(async () => {
    await close?.();
    close = undefined;
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it("a refused reminder request makes no model call", async () => {
    const pp = paypalWith((c) => (c.url.includes("/v2/invoicing/invoices?") ? { json: { items: [{ id: "INV2-A", status: "SENT", detail: { invoice_number: "1" }, amount: { currency_code: "USD", value: "10.00" } }] } } : undefined));
    const ai = new FakeAiProvider([offlineReply], { record: true });
    const app = await startApp({ settings: loadSettings({ AI_RATE_LIMIT_PER_IP: "1", AI_DAILY_CAP: "50" }), ai, paypal: pp.client, paypalConfig: FAKE_CONFIG });
    close = app.close;
    expect((await app.post("/api/invoices/nudge", {})).status).toBe(200);
    const calls = ai.calls.length;
    expect(calls).toBeGreaterThan(0);
    expect((await app.post("/api/invoices/nudge", {})).status).toBe(429);
    expect(ai.calls.length).toBe(calls);
  });

  const SCRIPT = fileURLToPath(new URL("../scripts/prepublish-check.mjs", import.meta.url));
  const git = (...a: string[]) => execFileSync("git", a, { cwd: dir!, stdio: "pipe" });
  const check = () => spawnSync(process.execPath, [SCRIPT], { cwd: dir!, encoding: "utf8" });
  const bait = ["AKIA", "Q3ZK7Y2N5M8P1R4T"].join("");

  it("prepublish-check reads what git will publish, not only the working copy", () => {
    dir = mkdtempSync(path.join(tmpdir(), "prepub-"));
    git("init", "-q");
    writeFileSync(path.join(dir, "a.txt"), `key ${bait}\n`);
    git("add", "a.txt");
    writeFileSync(path.join(dir, "a.txt"), "key removed\n");
    expect(check().status).toBe(1);
    git("add", "a.txt");
    expect(check().status).toBe(0);
  });

  it("prepublish-check does not pass a file it is too large to read", () => {
    dir = mkdtempSync(path.join(tmpdir(), "prepub-"));
    git("init", "-q");
    writeFileSync(path.join(dir, "big.js"), "x".repeat(6 * 1024 * 1024));
    git("add", "big.js");
    const r = check();
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/big\.js.*too-large-to-scan/);
  });
});
