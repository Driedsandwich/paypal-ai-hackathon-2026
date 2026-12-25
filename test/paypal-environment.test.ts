import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadSettings } from "../src/config.js";
import { approvePolicy, openOkuriMcpServer, type OkuriMcpOptions } from "../src/mcp/server.js";
import type { PayPalEnv } from "../src/paypal/config.js";
import { describeExecutionError } from "../src/server.js";
import { PayPalTimeoutError } from "../src/paypal/client.js";
import { paypalChip, paypalNotice, paypalPlace } from "../web/src/paypal-env.js";
import { FAKE_CONFIG, fakeEmail } from "./helpers/fake-fetch.js";
import { startApp } from "./helpers/http.js";
import { paypalWith } from "./helpers/paypal.js";

// What the MCP server, the API and the web UI say about real money has to follow the PayPal
// environment of the Okuri they talk to. "live" here is only the setting: the PayPal client is
// the fake one, so nothing in this file can reach PayPal.

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

const BUYERS = { DEMO_BUYER_EMAILS: fakeEmail("b1") };

async function okuri(env: PayPalEnv | "simulated" | "none") {
  const app = await startApp(
    env === "simulated"
      ? { settings: loadSettings({ PAYPAL_OFFLINE_DEMO: "true" }) }
      : env === "none"
        ? { settings: loadSettings(BUYERS) }
        : { settings: loadSettings(BUYERS), paypalConfig: { ...FAKE_CONFIG, env }, paypal: paypalWith(() => undefined).client },
  );
  closers.push(app.close);
  return app;
}

async function connect(base: string, options: OkuriMcpOptions = {}) {
  const server = await openOkuriMcpServer({ baseUrl: base, ...options });
  const client = new Client({ name: "okuri-test", version: "0.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  closers.push(() => client.close());
  return client;
}

const GATE = ["okuri_approve_proposal", "okuri_reject_proposal"];
const gateOf = async (client: Client) => (await client.listTools()).tools.map((t) => t.name).filter((n) => GATE.includes(n)).sort();
/** Everything an agent reads about this server: instructions and tool descriptions. */
const everything = async (client: Client) => [client.getInstructions() ?? "", ...(await client.listTools()).tools.map((t) => t.description ?? "")].join("\n");
type Result = { isError?: boolean; content: Array<{ type: string; text?: string }> };
const data = (r: unknown) => JSON.parse((r as Result).content[0]!.text!);

/** fetch that answers /api/health itself (or fails) and passes everything else on. */
function healthAnswers(answer: () => Response | Promise<Response>, seen: string[] = []): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    const { pathname } = new URL(String(url));
    seen.push(`${init?.method ?? "GET"} ${pathname}`);
    return pathname === "/api/health" ? answer() : fetch(url, init);
  }) as typeof fetch;
}
const health = (paypal: unknown) => () => new Response(JSON.stringify({ ok: true, data: { paypal } }), { headers: { "Content-Type": "application/json" } });
const fails = () => {
  throw new TypeError("fetch failed");
};

describe("MCP: what it says and offers in each PayPal environment", () => {
  it("sandbox: no real money, approve and reject offered", async () => {
    const client = await connect((await okuri("sandbox")).base, { allowApprove: true });
    expect(client.getInstructions()).toMatch(/PayPal sandbox.*no real money moves/s);
    expect(await gateOf(client)).toEqual(GATE);
    expect(await everything(client)).not.toMatch(/live|real people/i);
  });

  it("simulation: no real money, nothing leaves the server, approve and reject offered", async () => {
    const client = await connect((await okuri("simulated")).base, { allowApprove: true });
    expect(client.getInstructions()).toMatch(/simulat.*no real money moves/s);
    expect(await gateOf(client)).toEqual(GATE);
  });

  it("live: says real money, never says sandbox, and hides approve and reject", async () => {
    const client = await connect((await okuri("live")).base, { allowApprove: true });
    expect(client.getInstructions()).toMatch(/LIVE.*real money/s);
    expect(await everything(client)).not.toMatch(/sandbox|no real money/i);
    expect(await gateOf(client)).toEqual([]);
  });

  it("live with the explicit setting: offered, and the approve tool says real money", async () => {
    const client = await connect((await okuri("live")).base, { allowApprove: "live" });
    expect(await gateOf(client)).toEqual(GATE);
    const text = await everything(client);
    expect(text).not.toMatch(/sandbox|no real money/i);
    const approve = (await client.listTools()).tools.find((t) => t.name === "okuri_approve_proposal")!;
    expect(approve.description).toMatch(/LIVE.*real money/s);
  });

  it("PayPal not connected: says so and hides approve and reject", async () => {
    const client = await connect((await okuri("none")).base, { allowApprove: true });
    expect(client.getInstructions()).toMatch(/not connected/);
    expect(client.getInstructions()).not.toMatch(/no real money/);
    expect(await gateOf(client)).toEqual([]);
  });

  it.each([
    ["the health call fails", fails],
    ["the answer is not JSON (still waking up)", () => new Response("<html>waking up</html>", { status: 503 })],
    ["the answer has no PayPal part", health(undefined)],
    ["the environment is a word this version does not know", health({ configured: true, env: "production", offline: false })],
    ["PayPal is connected but the environment is missing", health({ configured: true, env: null, offline: false })],
  ])("cannot tell (%s): treats it as possibly real and hides approve and reject", async (_name, answer) => {
    const app = await okuri("sandbox");
    const client = await connect(app.base, { allowApprove: true, fetch: healthAnswers(answer) });
    expect(client.getInstructions()).toMatch(/could not (be )?confirm.*may be real/is);
    expect(await everything(client)).not.toMatch(/no real money/i);
    expect(await gateOf(client)).toEqual([]);
  });

  it("OKURI_MCP_ALLOW_APPROVE=0 hides the tools everywhere", async () => {
    for (const env of ["sandbox", "simulated", "live"] as const) {
      expect(await gateOf(await connect((await okuri(env)).base, { allowApprove: false })), env).toEqual([]);
    }
  });
});

describe("MCP: the environment is asked again", () => {
  it("offers the tools once a sleeping server answers sandbox, and tells the client", async () => {
    const app = await okuri("sandbox");
    let awake = false;
    const client = await connect(app.base, { allowApprove: true, fetch: healthAnswers(() => (awake ? fetch(`${app.base}/api/health`) : fails())) });
    let changed = 0;
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => void (changed += 1));
    expect(await gateOf(client)).toEqual([]);
    awake = true;
    await client.callTool({ name: "okuri_health", arguments: {} });
    expect(await gateOf(client)).toEqual(GATE);
    expect(changed).toBeGreaterThan(0);
  });

  it("asks once more by itself after a start that could not tell", async () => {
    const app = await okuri("sandbox");
    let asked = 0;
    const client = await connect(app.base, { allowApprove: true, fetch: healthAnswers(() => (++asked === 1 ? fails() : fetch(`${app.base}/api/health`))) });
    expect(client.getInstructions()).toMatch(/may be real/);
    await vi.waitFor(async () => expect(await gateOf(client)).toEqual(GATE));
  });

  it.each([
    ["live", health({ configured: true, env: "live", offline: false }), /LIVE/],
    ["unreachable", fails, /could not/i],
  ])("does not approve when the server has become %s since the start", async (_name, later, message) => {
    const app = await okuri("simulated");
    const seen: string[] = [];
    let changed = false;
    const client = await connect(app.base, { allowApprove: true, fetch: healthAnswers(() => (changed ? later() : fetch(`${app.base}/api/health`)), seen) });
    const id = data(await client.callTool({ name: "okuri_list_proposals", arguments: { status: "pending" } }))[0].id as string;
    changed = true;
    const r = (await client.callTool({ name: "okuri_approve_proposal", arguments: { proposal_id: id } })) as Result;
    expect(r.isError).toBe(true);
    expect(data(r).error.message).toMatch(message);
    expect(seen.filter((s) => s.startsWith("POST"))).toEqual([]);
    expect(await gateOf(client)).toEqual([]);
  });

  it("with the live setting too, a yes given for the sandbox is not used for live", async () => {
    const app = await okuri("simulated");
    const seen: string[] = [];
    const live = health({ configured: true, env: "live", offline: false });
    let changed = false;
    const client = await connect(app.base, { allowApprove: "live", fetch: healthAnswers(() => (changed ? live() : fetch(`${app.base}/api/health`)), seen) });
    const id = data(await client.callTool({ name: "okuri_list_proposals", arguments: { status: "pending" } }))[0].id as string;
    changed = true;
    const first = (await client.callTool({ name: "okuri_approve_proposal", arguments: { proposal_id: id } })) as Result;
    expect(data(first).error).toMatchObject({ code: "environment_changed", message: expect.stringMatching(/LIVE/) });
    expect(seen.filter((s) => s.startsWith("POST"))).toEqual([]);
    const approve = (await client.listTools()).tools.find((t) => t.name === "okuri_approve_proposal")!;
    expect(approve.description).toMatch(/LIVE/);
    expect(data(await client.callTool({ name: "okuri_approve_proposal", arguments: { proposal_id: id } })).status).toBe("executed");
  });

  it("also when another call noticed the change first", async () => {
    const app = await okuri("simulated");
    const seen: string[] = [];
    const live = health({ configured: true, env: "live", offline: false });
    let changed = false;
    const client = await connect(app.base, { allowApprove: "live", fetch: healthAnswers(() => (changed ? live() : fetch(`${app.base}/api/health`)), seen) });
    changed = true;
    await client.callTool({ name: "okuri_health", arguments: {} });
    const first = (await client.callTool({ name: "okuri_approve_proposal", arguments: { proposal_id: "p1" } })) as Result;
    expect(data(first).error.code).toBe("environment_changed");
    expect(seen.filter((s) => s.startsWith("POST"))).toEqual([]);
  });

  it.each(["at once", "one after the other"])("one yes for two proposals sends neither of them: %s", async (how) => {
    const app = await okuri("simulated");
    const seen: string[] = [];
    const live = health({ configured: true, env: "live", offline: false });
    let changed = false;
    const client = await connect(app.base, { allowApprove: "live", fetch: healthAnswers(() => (changed ? live() : fetch(`${app.base}/api/health`)), seen) });
    changed = true;
    const approve = (id: string) => client.callTool({ name: "okuri_approve_proposal", arguments: { proposal_id: id } }) as Promise<Result>;
    const answers = how === "at once" ? await Promise.all([approve("p1"), approve("p2")]) : [await approve("p1"), await approve("p2")];
    expect(answers.map((r) => data(r).error.code)).toEqual(["environment_changed", "environment_changed"]);
    expect(seen.filter((s) => s.startsWith("POST"))).toEqual([]);
  });

  it.each(["cancelled by the client", "client gone"])("sends nothing when the approval is stopped during the check: %s", async (how) => {
    const app = await okuri("simulated");
    const seen: string[] = [];
    let slow: (() => void) | undefined;
    let wait = false;
    const sandbox = health({ configured: true, env: "sandbox", offline: false });
    const answers = healthAnswers(() => sandbox(), seen);
    const gone = new AbortController();
    const client = await connect(app.base, {
      allowApprove: true,
      signal: gone.signal,
      fetch: (async (url: any, init: any) => {
        // Answers late, and pays no attention to the signal: the worst case.
        if (wait && String(url).endsWith("/api/health")) await new Promise<void>((r) => (slow = r));
        return answers(url, init);
      }) as typeof fetch,
    });
    wait = true;
    const cancel = new AbortController();
    const call = client.callTool({ name: "okuri_approve_proposal", arguments: { proposal_id: "p1" } }, undefined, { signal: cancel.signal }).catch(() => undefined);
    await vi.waitFor(() => expect(slow).toBeDefined());
    (how === "client gone" ? gone : cancel).abort();
    await new Promise((r) => setTimeout(r, 50));
    slow!();
    await call;
    await new Promise((r) => setTimeout(r, 100));
    expect(seen.filter((s) => s.startsWith("POST"))).toEqual([]);
  });

  it("a refusal says what helps in that case", async () => {
    const app = await okuri("simulated");
    const ask = async (allowApprove: OkuriMcpOptions["allowApprove"], later: () => Response) => {
      let changed = false;
      const client = await connect(app.base, { allowApprove, fetch: healthAnswers(() => (changed ? later() : fetch(`${app.base}/api/health`))) });
      changed = true;
      return data(await client.callTool({ name: "okuri_approve_proposal", arguments: { proposal_id: "p1" } })).error.message as string;
    };
    expect(await ask("live", health({ configured: false, env: null, offline: false }))).toMatch(/Connect PayPal/);
    const unknown = await ask(true, fails as () => Response);
    expect(unknown).toMatch(/okuri_health/);
    expect(unknown).not.toMatch(/ALLOW_APPROVE/);
    expect(await ask(true, health({ configured: true, env: "live", offline: false }))).toMatch(/OKURI_MCP_ALLOW_APPROVE=live/);
  });

  it("stops the background question when the client leaves", async () => {
    let asked = 0;
    let stopped = false;
    const never = ((_url: unknown, init?: RequestInit) =>
      ++asked === 1
        ? Promise.reject(new TypeError("fetch failed"))
        : new Promise((_, reject) => init!.signal!.addEventListener("abort", () => ((stopped = true), reject(init!.signal!.reason))))) as typeof fetch;
    const client = await connect("http://127.0.0.1:1", { allowApprove: true, fetch: never });
    await vi.waitFor(() => expect(asked).toBe(2));
    await client.close();
    await vi.waitFor(() => expect(stopped).toBe(true));
  });

  it("approves a proposal on a live server only with the explicit setting", async () => {
    const app = await okuri("simulated"); // the approval itself runs in the in-memory simulation
    const live = health({ configured: true, env: "live", offline: false });
    const client = await connect(app.base, { allowApprove: "live", fetch: healthAnswers(live) });
    const id = data(await client.callTool({ name: "okuri_list_proposals", arguments: { status: "pending" } }))[0].id as string;
    expect(data(await client.callTool({ name: "okuri_approve_proposal", arguments: { proposal_id: id } })).status).toBe("executed");
  });
});

describe("OKURI_MCP_ALLOW_APPROVE", () => {
  it.each([
    [undefined, true],
    ["", true],
    ["1", true],
    ["live", "live"],
    [" LIVE ", "live"],
    ["0", false],
    ["false", false],
    ["off", false],
    ["something else", false],
  ])("%j -> %j", (value, policy) => {
    expect(approvePolicy(value)).toBe(policy);
  });
});

describe("API texts", () => {
  it("live: the notice and the banner say real money, and nothing says sandbox", async () => {
    const d = (await (await okuri("live")).get("/api/health")).body.data;
    expect(d.demo.notice).toMatch(/live PayPal account/i);
    expect(d.banner.join(" ")).toMatch(/real money/i);
    expect(`${d.demo.notice} ${d.banner.join(" ")}`).not.toMatch(/sandbox/i);
  });

  it("sandbox: the notice stays, without a real-money banner", async () => {
    const d = (await (await okuri("sandbox")).get("/api/health")).body.data;
    expect(d.demo.notice).toBe("Demo mode: you act as the seller of a shared PayPal sandbox account.");
    expect(d.banner.join(" ")).not.toMatch(/real money/i);
  });

  it("sample invoices do not tell a live buyer that it is the sandbox", async () => {
    const live = await (await okuri("live")).post("/api/demo/seed");
    expect(live.status).toBe(201);
    expect(JSON.stringify(live.body)).not.toMatch(/sandbox/i);
    const sb = await (await okuri("sandbox")).post("/api/demo/seed");
    expect(JSON.stringify(sb.body)).toMatch(/Pay securely with PayPal \(sandbox\)/);
  });

  it("errors on a live server do not call the account a sandbox", async () => {
    // An order on the same account that this app did not create.
    const other = paypalWith(() => ({ json: { id: "ORDER-X", status: "COMPLETED", purchase_units: [{}] } })).client;
    const app = await startApp({ settings: loadSettings(BUYERS), paypalConfig: { ...FAKE_CONFIG, env: "live" }, paypal: other });
    closers.push(app.close);
    const tracking = await app.post("/api/tracking", { kind: "order", order_id: "ORDER-X", capture_id: "CAP-X", carrier: "Japan Post", tracking_number: "EJ123456789JP" });
    expect(tracking.status).toBe(403);
    const none = await startApp({ settings: loadSettings({}), paypalConfig: { ...FAKE_CONFIG, env: "live" }, paypal: paypalWith(() => undefined).client });
    closers.push(none.close);
    const invoice = await none.post("/api/invoices/prepare", { listing: { title: "Tea bowl", price: { currency_code: "USD", value: "80.00" } }, buyer: { alias: "Demo buyer 1" } });
    expect(invoice.body.error.code).toBe("no_demo_buyers");
    expect(JSON.stringify([tracking.body, invoice.body])).not.toMatch(/sandbox/i);
  });

  it("a timed-out write does not send a live seller to the sandbox", () => {
    const err = new PayPalTimeoutError("POST", "/v2/invoicing/invoices", 1000);
    expect(String(describeExecutionError(err).message)).toMatch(/check .*PayPal/);
    expect(String(describeExecutionError(err).message)).not.toMatch(/sandbox/i);
  });
});

describe("web UI texts", () => {
  const p = (configured: boolean, env: string | null, offline = false) => ({ configured, env, offline, webhookConfigured: true });
  it("follow the environment", () => {
    expect([paypalChip(p(true, "sandbox")), paypalNotice(p(true, "sandbox")), paypalPlace(p(true, "sandbox"))]).toEqual(["PayPal sandbox", "PayPal sandbox, no real money", "the PayPal sandbox"]);
    expect([paypalChip(p(true, "live")), paypalNotice(p(true, "live")), paypalPlace(p(true, "live"))]).toEqual(["PayPal live", "LIVE PayPal: approved actions move real money", "the live PayPal account"]);
    expect(paypalNotice(p(true, "sandbox", true))).toBe("offline: PayPal is simulated");
    expect(paypalNotice(p(false, null))).toBe("PayPal is not connected");
  });
  it("never call an unknown environment the sandbox", () => {
    for (const env of [null, "production"]) {
      const all = [paypalChip(p(true, env)), paypalNotice(p(true, env)), paypalPlace(p(true, env))].join(" ");
      expect(all).not.toMatch(/sandbox|no real money/i);
      expect(paypalNotice(p(true, env))).toMatch(/may be real/);
    }
  });
});
