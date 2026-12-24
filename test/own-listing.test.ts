import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_MODELS, type AiProvider } from "../src/ai/index.js";
import { AiTimeoutError } from "../src/ai/ai-sdk-provider.js";
import { loadSettings } from "../src/config.js";
import { FAKE_CONFIG, fakeEmail } from "./helpers/fake-fetch.js";
import { startApp } from "./helpers/http.js";
import { paypalWith } from "./helpers/paypal.js";

// The seller can bill with their own words while the AI is slow, down or out of quota.

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

const LISTING = { title: "Handmade tea bowl", description: "Stoneware.", price: { currency_code: "USD", value: "80.00" }, quantity: 1 };
const BUYER = { alias: "Demo buyer 1" };
const NOTE = "Thank you for buying my tea bowl.";

async function start(env: Record<string, string> = {}) {
  const ai = { name: "google", calls: 0, async complete() { ai.calls += 1; throw new AiTimeoutError(30_000); } } satisfies AiProvider & { calls: number };
  const app = await startApp({ paypalConfig: FAKE_CONFIG, paypal: paypalWith(() => undefined).client, ai, settings: loadSettings({ DEMO_BUYER_EMAILS: fakeEmail("b1"), ...env }) });
  close = app.close;
  return { app, ai };
}

describe("billing with the seller's own note", () => {
  it("prepares the invoice without calling the AI, and the note is sent as written", async () => {
    const { app, ai } = await start();
    const r = await app.post("/api/invoices/prepare", { listing: LISTING, buyer: BUYER, note: `  ${NOTE} ` });
    expect(r.status).toBe(200);
    expect(ai.calls).toBe(0);
    expect(r.body.data.generated_by).toEqual({ provider: "seller" });
    expect(r.body.data.proposal.payload.invoice.detail.note).toBe(NOTE);
  });

  it("does the same on both payment-link routes", async () => {
    const { app, ai } = await start({ PAYMENT_PATH: "order" });
    for (const p of ["/api/invoices/prepare", "/api/payment-links/prepare"]) {
      const r = await app.post(p, { listing: LISTING, buyer: BUYER, note: NOTE });
      expect(r.status, p).toBe(200);
      expect(r.body.data.buyer_message.note).toBe(NOTE);
    }
    expect(ai.calls).toBe(0);
  });

  it("still works when the AI request limit is used up; a request without a note is refused", async () => {
    const { app, ai } = await start({ AI_RATE_LIMIT_PER_IP: "1" });
    expect((await app.post("/api/invoices/prepare", { listing: LISTING, buyer: BUYER })).status).toBe(504);
    expect(ai.calls).toBe(1);
    expect((await app.post("/api/invoices/prepare", { listing: LISTING, buyer: BUYER })).status).toBe(429);
    expect((await app.post("/api/invoices/prepare", { listing: LISTING, buyer: BUYER, note: NOTE })).status).toBe(200);
    expect(ai.calls).toBe(1);
  });

  it("refuses an empty or too long note", async () => {
    const { app } = await start();
    for (const note of ["   ", "x".repeat(1001)]) expect((await app.post("/api/invoices/prepare", { listing: LISTING, buyer: BUYER, note })).status).toBe(400);
  });
});

it("the default Gemini model is not the one Google reroutes to a slower model", () => {
  expect(DEFAULT_MODELS.google).toBe("gemini-3.5-flash-lite");
});
