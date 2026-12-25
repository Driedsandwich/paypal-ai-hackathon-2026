#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { McpServer, type RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { BuyerSchema, JpItemSchema, ListingForSaleSchema, ShipmentFactsSchema } from "../agent/schemas.js";

/**
 * Okuri as an MCP server (stdio). It only calls Okuri's own JSON API over HTTP: the same
 * routes, validation, limits and approval gate the web UI uses. Writes to PayPal are
 * proposals; nothing is sent until a proposal is approved.
 *
 * What the tools say about real money follows the PayPal environment that Okuri reports. The
 * approve and reject tools (marked destructive, so the client asks the person before each call)
 * are offered when that is the sandbox or the simulation. On live PayPal, or when Okuri does not
 * say, they are offered only with OKURI_MCP_ALLOW_APPROVE=live; without a PayPal connection never.
 * OKURI_MCP_ALLOW_APPROVE=0 removes them everywhere.
 */

export const DEFAULT_OKURI_URL = "https://okuri.onrender.com";
/** A sleeping free instance can take about a minute to wake up. */
export const REQUEST_TIMEOUT_MS = 120_000;
/** How long the start waits for the environment; clients give up on a slow server themselves. */
export const STARTUP_TIMEOUT_MS = 10_000;
const SESSION_COOKIE = "okuri_sid";

export type ApprovePolicy = boolean | "live";

/** OKURI_MCP_ALLOW_APPROVE: unset, 1 or true = sandbox and simulation; live = also live and unknown; else never. */
export function approvePolicy(value: string | undefined): ApprovePolicy {
  const v = (value ?? "").trim().toLowerCase();
  if (v === "live") return "live";
  return v === "" || v === "1" || v === "true";
}

/** The PayPal behind the Okuri this server talks to. "unknown" is handled as if it were live. */
export type PayPalMode = "sandbox" | "simulated" | "live" | "none" | "unknown";

/** Reads the mode from /api/health. Anything unexpected is "unknown", never "sandbox". */
function modeOf(health: unknown): PayPalMode {
  const p = (health as { paypal?: { configured?: unknown; env?: unknown; offline?: unknown } } | undefined)?.paypal;
  if (!p || typeof p !== "object") return "unknown";
  if (p.offline === true) return "simulated";
  if (p.configured === false) return "none";
  return p.env === "sandbox" || p.env === "live" ? p.env : "unknown";
}

function mayApprove(policy: ApprovePolicy | undefined, mode: PayPalMode): boolean {
  if (policy === "live") return mode !== "none";
  return policy === true && isSafe(mode);
}

export interface OkuriMcpOptions {
  /** Base URL of an Okuri instance, e.g. https://okuri.onrender.com. */
  baseUrl?: string;
  /** Value of the okuri_sid cookie to work in an existing session (e.g. the seller's browser). */
  session?: string;
  /**
   * When to offer okuri_approve_proposal and okuri_reject_proposal: false (the default of this
   * option) never, true in the sandbox and the simulation, "live" also on live PayPal and when
   * the environment is not known. The command line uses true unless OKURI_MCP_ALLOW_APPROVE
   * says otherwise (see approvePolicy).
   */
  allowApprove?: ApprovePolicy;
  /** Request timeout in milliseconds. */
  timeoutMs?: number;
  /** Timeout of the environment check at the start, in milliseconds. */
  startupTimeoutMs?: number;
  /** The client left: ends the background environment check; an approval that is not sent yet is not sent. */
  signal?: AbortSignal;
  /** For tests. */
  fetch?: typeof fetch;
}

const MODE_NOTES: Record<PayPalMode, string> = {
  sandbox: "This Okuri is connected to the PayPal sandbox (the test environment), so no real money moves.",
  simulated: "This Okuri simulates PayPal in memory: nothing is sent to PayPal, so no real money moves.",
  live: "This Okuri is connected to LIVE PayPal: an approved proposal reaches real people and moves real money.",
  none: "PayPal is not connected on this Okuri, so invoices, tracking and disputes do not work until its owner connects it.",
  unknown: "Okuri could not confirm which PayPal environment it is connected to (it may still be waking up). Treat every proposal as if it may be real money until okuri_health says otherwise.",
};

/** The instructions are sent once, at the start, so they describe the mode found then. */
export const serverInstructions = (mode: PayPalMode): string => [
  "Okuri is an AI export desk for small Japanese sellers who sell abroad with PayPal: it turns a Japanese item into an English listing, prepares invoices and tracking, and helps answer buyer disputes.",
  "Every write to PayPal is a PROPOSAL. Tools named prepare/add/build only create proposals and send nothing to PayPal. A proposal runs only after it passes the approval gate, which works the same for a person in the web UI and for an AI agent.",
  `${MODE_NOTES[mode]} okuri_health gives the current state.`,
  "Recommended flow: okuri_list_journeys to see the sales, okuri_prepare_invoice or okuri_add_tracking to create a proposal, okuri_list_proposals to show it to the seller, then let the seller approve it (in the web UI's Approvals page, or with okuri_approve_proposal when that tool is available and the seller has explicitly said to approve).",
  "Never approve a proposal on your own initiative.",
].join("\n");

interface ApiError {
  code: string;
  message: string;
  [key: string]: unknown;
}

type ApiResult = { ok: true; data: unknown } | { ok: false; status: number; error: ApiError };

const ID = z.string().trim().min(1).max(255).regex(/^[A-Za-z0-9_-]+$/, "letters, digits, - and _ only");
const PROPOSAL_STATUSES = ["pending", "executing", "executed", "failed", "rejected", "unknown", "obsolete", "expired"] as const;

const READ: ToolAnnotations = { readOnlyHint: true, openWorldHint: false };
/** Creates a proposal in the session; nothing reaches PayPal. */
const PROPOSE: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const isSafe = (mode: PayPalMode): boolean => mode === "sandbox" || mode === "simulated";

/** Why an approval was not carried out, and what to do about it. */
function notApproved(mode: PayPalMode, changed: boolean): CallToolResult {
  const next =
    mode === "none"
      ? "Connect PayPal on that server first."
      : changed
        ? "This changed since the tools were described, so nothing was sent. Tell the seller, and approve again only if they still want it."
        : mode === "unknown"
          ? "Call okuri_health and try again when it answers; the seller can also approve in the web UI's Approvals page."
          : "The seller can approve in the web UI's Approvals page. To approve from here, they have to set OKURI_MCP_ALLOW_APPROVE=live.";
  return text({ error: { code: changed ? "environment_changed" : "approval_not_offered", message: `Nothing was approved or sent. ${MODE_NOTES[mode]} ${next}` } }, true);
}

/** Where an approved proposal goes. */
const DESTINATION: Record<PayPalMode, string> = {
  sandbox: "to PayPal (sandbox)",
  simulated: "to the in-memory PayPal simulation (nothing leaves the Okuri server)",
  live: "to LIVE PayPal: real people and real money",
  none: "to PayPal (not connected at the moment)",
  unknown: "to PayPal, in an environment Okuri has not confirmed: it may be real money",
};
const approveDescription = (mode: PayPalMode) =>
  `Approve one pending proposal. Sends the proposal's exact payload ${DESTINATION[mode]}. Only call after the seller has reviewed the proposal and explicitly said to approve it. The stored payload runs as it is; nothing in this call can change it.`;
const REJECT_DESCRIPTION =
  "Reject one pending proposal so it can never run. Nothing is sent to PayPal. It is part of the same approval gate as okuri_approve_proposal, so call it only when the seller has said to reject it.";
const GATE: ToolAnnotations = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };

function text(value: unknown, isError = false): CallToolResult {
  return { content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }], ...(isError ? { isError: true } : {}) };
}

/** Drops keys whose value is undefined, so optional tool arguments are not sent as null. */
function defined(obj: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));
}

/**
 * Asks Okuri for its PayPal environment, then builds the server with matching texts and tools.
 * The answer is asked for again after a start that could not tell, on every okuri_health call
 * and right before every approval.
 */
export async function openOkuriMcpServer(options: OkuriMcpOptions = {}): Promise<McpServer> {
  const base = (options.baseUrl ?? DEFAULT_OKURI_URL).replace(/\/+$/, "");
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const doFetch = options.fetch ?? fetch;
  let cookie: string | undefined = options.session ? `${SESSION_COOKIE}=${options.session}` : undefined;
  let bootstrap: Promise<void> | undefined;

  /** Without OKURI_SESSION: take a fresh demo session from the site once, before the first call. */
  function ensureSession(): Promise<void> {
    if (cookie) return Promise.resolve();
    bootstrap ??= (async () => {
      const res = await doFetch(`${base}/`, { signal: AbortSignal.timeout(timeoutMs), redirect: "manual" });
      await res.arrayBuffer().catch(() => undefined);
      const set = res.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE}=`));
      if (!set) throw new Error(`${base}/ did not hand out a demo session (no ${SESSION_COOKIE} cookie, HTTP ${res.status}); is OKURI_URL an Okuri server?`);
      cookie = set.split(";")[0]!;
    })().catch((err) => {
      bootstrap = undefined; // try again on the next call
      throw err;
    });
    return bootstrap;
  }

  /** The environment as Okuri reports it now (no session needed). Never throws. */
  async function askMode(ms: number, stop?: AbortSignal): Promise<PayPalMode> {
    try {
      const res = await doFetch(`${base}/api/health`, { headers: { Accept: "application/json" }, signal: stop ? AbortSignal.any([stop, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms) });
      const parsed: any = await res.json();
      return res.ok && parsed?.ok === true ? modeOf(parsed.data) : "unknown";
    } catch {
      return "unknown";
    }
  }

  async function call(method: "GET" | "POST", path: string, body?: unknown, stop?: AbortSignal): Promise<ApiResult> {
    await ensureSession();
    stop?.throwIfAborted(); // nothing is sent yet; once it is, only the answer tells what happened
    const headers: Record<string, string> = { Cookie: cookie!, Accept: "application/json" };
    if (method === "POST") headers["Content-Type"] = "application/json";
    const res = await doFetch(`${base}${path}`, {
      method,
      headers,
      ...(method === "POST" ? { body: JSON.stringify(body ?? {}) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const raw = await res.text();
    let parsed: any;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { ok: false, status: res.status, error: { code: "unexpected_response", message: `Okuri answered HTTP ${res.status} without JSON (it may still be waking up; try again in a minute).` } };
    }
    if (parsed && parsed.ok === true) return { ok: true, data: parsed.data };
    const error: ApiError = parsed?.error && typeof parsed.error.code === "string" ? parsed.error : { code: "unexpected_response", message: `Okuri answered HTTP ${res.status} in an unknown shape.` };
    return { ok: false, status: res.status, error };
  }

  /** Runs one API call and shapes the MCP result: data as JSON text, or an error result. */
  async function run(method: "GET" | "POST", path: string, body?: unknown, onAnswer?: (r?: ApiResult) => void, stop?: AbortSignal): Promise<CallToolResult> {
    try {
      const r = await call(method, path, body, stop);
      onAnswer?.(r);
      return r.ok ? text(r.data) : text({ error: r.error }, true);
    } catch (err) {
      onAnswer?.();
      const timedOut = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
      const message = timedOut ? `No answer from ${base} within ${Math.round(timeoutMs / 1000)} seconds.` : err instanceof Error ? err.message : String(err);
      return text({ error: { code: timedOut ? "timeout" : "request_failed", message } }, true);
    }
  }

  let mode = await askMode(Math.min(timeoutMs, options.startupTimeoutMs ?? STARTUP_TIMEOUT_MS));
  const server = new McpServer({ name: "okuri", version: "0.1.0" }, { instructions: serverInstructions(mode) });
  let gate: { approve: RegisteredTool; reject: RegisteredTool } | undefined;
  /** Set once the environment stopped being a safe one: the proposals refused once since then. */
  let refusedSinceReal: Set<string> | undefined;

  /** Brings the approve and reject tools in line with the mode (the client is told of changes). */
  function setMode(next: PayPalMode): void {
    if (next === mode) return;
    if (isSafe(mode) || isSafe(next)) refusedSinceReal = isSafe(next) ? undefined : new Set();
    mode = next;
    const enabled = mayApprove(options.allowApprove, mode);
    gate?.approve.update({ description: approveDescription(mode), enabled });
    gate?.reject.update({ enabled });
  }

  server.registerTool(
    "okuri_health",
    { title: "Okuri status", description: "Okuri configuration status: AI model, which PayPal environment it is connected to, demo buyers, limits and banner messages.", inputSchema: {}, annotations: { ...READ, title: "Okuri status" } },
    () =>
      run("GET", "/api/health", undefined, (r) => setMode(r?.ok ? modeOf(r.data) : "unknown")),
  );

  server.registerTool(
    "okuri_list_journeys",
    {
      title: "List sales (journeys)",
      description: "List the seller's sales as journeys: each has its steps, the current stage, the next suggested action (often a pending proposal), the dispute branch, activity and counts. Start here.",
      inputSchema: {},
      annotations: { ...READ, title: "List sales (journeys)" },
    },
    () => run("GET", "/api/journeys"),
  );

  server.registerTool(
    "okuri_draft_listing",
    {
      title: "Draft an English listing",
      description: "Turn a Japanese item (title, description, price in JPY) into an English listing with a USD price. Starts a new draft journey and returns its sale_id. Uses the AI model (rate limited). Sends nothing to PayPal.",
      inputSchema: {
        item: JpItemSchema.describe("The item as the seller would type it, in Japanese"),
        country: z.string().regex(/^[A-Z]{2}$/).optional().describe("Destination country, ISO 3166-1 alpha-2 (default US)"),
      },
      annotations: { ...PROPOSE, title: "Draft an English listing" },
    },
    ({ item, country }) => run("POST", "/api/listings/draft", defined({ item, country })),
  );

  server.registerTool(
    "okuri_prepare_invoice",
    {
      title: "Prepare an invoice proposal",
      description:
        "Prepare a PayPal invoice (or payment link, depending on the server's payment path) for a demo buyer and a buyer note. Creates a PROPOSAL only; nothing is sent to PayPal until the seller approves it. The buyer is chosen by demo alias (see okuri_health), never by email. Pass sale_id to continue a draft from okuri_draft_listing.",
      inputSchema: {
        listing: ListingForSaleSchema.describe("What to bill: English title, description, price (and optional shipping in the same currency)"),
        buyer: BuyerSchema.describe('The demo buyer, e.g. { "alias": "Demo buyer 1" }'),
        sale_id: z.string().max(20).optional().describe("Continue this draft journey instead of starting a new one"),
        country: z.string().regex(/^[A-Z]{2}$/).optional().describe("Destination country, ISO 3166-1 alpha-2"),
        title_ja: z.string().max(200).optional().describe("The item's Japanese title, if known"),
      },
      annotations: { ...PROPOSE, title: "Prepare an invoice proposal" },
    },
    (args) => run("POST", "/api/invoices/prepare", defined(args)),
  );

  server.registerTool(
    "okuri_add_tracking",
    {
      title: "Prepare a tracking proposal",
      description:
        "Add a carrier and tracking number to a sale that was paid. Creates a PROPOSAL only; nothing is sent to PayPal until the seller approves it. Only for invoices and orders this Okuri created. Use kind \"invoice\" with invoice_id (or transaction_id), or kind \"order\" with order_id and capture_id.",
      inputSchema: {
        kind: z.enum(["invoice", "order"]).describe("What the payment was made through"),
        invoice_id: ID.optional().describe('kind "invoice": the PayPal invoice id'),
        transaction_id: ID.optional().describe('kind "invoice": the payment transaction id, if the invoice id is not given'),
        order_id: ID.optional().describe('kind "order": the PayPal order id'),
        capture_id: ID.optional().describe('kind "order": the capture id of the order'),
        carrier: z.string().trim().min(1).max(64).describe("Carrier name, e.g. Japan Post"),
        tracking_number: z.string().trim().min(1).max(64).describe("Tracking number"),
        notify_buyer: z.boolean().optional().describe("Let PayPal email the buyer (default true)"),
      },
      annotations: { ...PROPOSE, openWorldHint: true, title: "Prepare a tracking proposal" },
    },
    (args) => run("POST", "/api/tracking", defined(args)),
  );

  server.registerTool(
    "okuri_list_proposals",
    {
      title: "List proposals",
      description: "List the proposals in this session (what the AI or the seller prepared), with kind, summary, exact payload and status (pending, executed, rejected, ...). Show pending ones to the seller before anything is approved.",
      inputSchema: { status: z.enum(PROPOSAL_STATUSES).optional().describe("Only proposals with this status") },
      annotations: { ...READ, title: "List proposals" },
    },
    ({ status }) => run("GET", `/api/proposals${status ? `?status=${encodeURIComponent(status)}` : ""}`),
  );

  server.registerTool(
    "okuri_list_disputes",
    {
      title: "List disputes",
      description: "List buyer disputes (cases) from PayPal and the ones Okuri knows about, with the linked sale and whether the seller can act on each.",
      inputSchema: {},
      annotations: { ...READ, openWorldHint: true, title: "List disputes" },
    },
    () => run("GET", "/api/disputes"),
  );

  server.registerTool(
    "okuri_build_evidence_pack",
    {
      title: "Build a dispute evidence pack",
      description:
        "Build an evidence pack and a reply draft for one dispute. Uses the AI model (rate limited). Creates PROPOSALS (provide evidence, send message) only for the actions PayPal currently allows; nothing is sent to PayPal until the seller approves them.",
      inputSchema: {
        dispute_id: ID.describe("PayPal dispute id, e.g. PP-D-1234"),
        invoice_id: ID.optional().describe("The invoice the dispute is about, if known"),
        tracking: ShipmentFactsSchema.optional().describe("Shipment facts: carrier, tracking_number, optional shipped_date and tracking_url"),
        seller_notes: z.string().max(2000).optional().describe("Facts from the seller to include"),
      },
      annotations: { ...PROPOSE, openWorldHint: true, title: "Build a dispute evidence pack" },
    },
    ({ dispute_id, ...rest }) => run("POST", `/api/disputes/${encodeURIComponent(dispute_id)}/evidence-pack`, defined(rest)),
  );

  if (options.allowApprove) {
    const approve = server.registerTool(
      "okuri_approve_proposal",
      {
        title: "Approve a proposal (sends to PayPal)",
        description: approveDescription(mode),
        inputSchema: { proposal_id: ID.describe("Id from okuri_list_proposals") },
        annotations: { ...GATE, title: "Approve a proposal (sends to PayPal)" },
      },
      async ({ proposal_id }, extra) => {
        // The Okuri behind the URL may have been restarted with another setting since the start.
        // A yes given while the texts said "no real money" does not count for a live account, so
        // each proposal is refused once after that change: one yes may have covered several.
        const stop = options.signal ? AbortSignal.any([extra.signal, options.signal]) : extra.signal;
        const now = await askMode(timeoutMs, stop);
        if (stop.aborted) return text({ error: { code: "cancelled", message: "Cancelled before anything was sent." } }, true);
        setMode(now);
        if (!mayApprove(options.allowApprove, mode)) return notApproved(mode, false);
        if (refusedSinceReal && !refusedSinceReal.has(proposal_id)) {
          refusedSinceReal.add(proposal_id);
          return notApproved(mode, true);
        }
        return run("POST", `/api/proposals/${encodeURIComponent(proposal_id)}/approve`, undefined, undefined, stop);
      },
    );
    const reject = server.registerTool(
      "okuri_reject_proposal",
      {
        title: "Reject a proposal",
        description: REJECT_DESCRIPTION,
        inputSchema: { proposal_id: ID.describe("Id from okuri_list_proposals") },
        annotations: { ...GATE, title: "Reject a proposal" },
      },
      ({ proposal_id }) => run("POST", `/api/proposals/${encodeURIComponent(proposal_id)}/reject`),
    );
    gate = { approve, reject };
    if (!mayApprove(options.allowApprove, mode)) {
      approve.disable();
      reject.disable();
    }
  }

  // The start did not wait for a sleeping server: ask once more, with the full timeout.
  if (mode === "unknown") {
    const closed = new AbortController();
    server.server.onclose = () => closed.abort();
    const stop = options.signal ? AbortSignal.any([closed.signal, options.signal]) : closed.signal;
    server.server.oninitialized = () => void askMode(timeoutMs, stop).then((m) => m !== "unknown" && setMode(m));
  }

  return server;
}

async function main(): Promise<void> {
  const session = process.env.OKURI_SESSION?.trim();
  const allowApprove = approvePolicy(process.env.OKURI_MCP_ALLOW_APPROVE);
  const gone = new AbortController();
  process.stdin.once("end", () => gone.abort());
  process.stdout.on("error", () => process.exit(0)); // the client closed the pipe: nobody to answer
  const server = await openOkuriMcpServer({
    signal: gone.signal,
    baseUrl: process.env.OKURI_URL?.trim() || DEFAULT_OKURI_URL,
    ...(session ? { session } : {}),
    allowApprove,
  });
  await server.connect(new StdioServerTransport());
  // stdout carries the protocol; anything for a human goes to stderr.
  console.error(`okuri MCP server ready (${process.env.OKURI_URL?.trim() || DEFAULT_OKURI_URL}; approve tools ${allowApprove === "live" ? "ON, live PayPal included" : allowApprove ? "ON for the sandbox and the simulation" : "off"})`);
}

function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
