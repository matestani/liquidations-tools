#!/usr/bin/env node
/**
 * Copyright 2026 liquidations.dev, MIT licence (see LICENSE).
 * liquidations MCP server (Model Context Protocol, stdio, JSON-RPC 2.0).
 * Gives AI assistants read-only tools over the liquidations.dev API: liquidation
 * events, minute totals, coverage and the limits of the key. One file plus
 * lib/api.mjs, no dependencies, Node >= 18. Logs go to stderr.
 *
 * Setup in a client (claude_desktop_config.json, .cursor/mcp.json, claude mcp add):
 *   { "mcpServers": { "liquidations": {
 *       "command": "npx",
 *       "args": ["--yes", "liquidations-dev", "mcp"],
 *       "env": { "LIQUIDATIONS_API_KEY": "liq_…" } } } }
 * (`npx liquidations-dev mcp` runs the CLI binary with the mcp subcommand, which loads this file;
 * a global install also provides the shorter `liquidations-mcp` binary.)
 *
 * Tools: get_liquidations, get_liquidation_summary, get_coverage, get_plan.
 */
import { readFileSync } from "node:fs";
import readline from "node:readline";
import {
  ACCOUNT_URL,
  DOCS_URL,
  PRICING_URL,
  ApiError,
  NetworkError,
  api,
  config,
  iso,
  usd,
} from "../lib/api.mjs";

const VERSION = (() => {
  try {
    return JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
  } catch {
    return "0.0.0";
  }
})();
const SERVER_NAME = "liquidations-dev";
const MAX_POINTS = 120; // rows returned by get_liquidation_summary
const MAX_WINDOW_MIN = 1440; // free plan: 24 hours; larger windows need from_ms

const SYMBOL = { type: "string", description: "Base coin, for example BTC or BTCUSDT. Omit for all coins." };
const EXCHANGE = {
  type: "string",
  description: "binance, bybit, okx, bitget, gate, hyperliquid, htx, lighter, aster or bitfinex. Omit for all exchanges.",
};
const MINUTES = { type: "number", description: "Length of the window in minutes, default 60. Free keys: at most 1440." };
const FROM = { type: "number", description: "Window start in ms epoch. Overrides minutes." };
const TO = { type: "number", description: "Window end in ms epoch, default now." };

const TOOLS = [
  {
    name: "get_liquidations",
    description:
      "Latest forced liquidation events from crypto exchanges, newest first. Every event carries time (UTC), exchange, " +
      "symbol as the exchange lists it, side (long or short), price, quantity, USD value and completeness " +
      "(full, partial or backfilled). Free keys see the last 24 hours only.",
    inputSchema: {
      type: "object",
      properties: {
        symbol: SYMBOL,
        exchange: EXCHANGE,
        side: { type: "string", enum: ["long", "short"], description: "Position side that was liquidated." },
        min_usd: { type: "number", description: "Minimum USD value of an event, for example 1000000 for whales only." },
        minutes: MINUTES,
        from_ms: FROM,
        to_ms: TO,
        limit: { type: "number", description: "Maximum number of events, 1 to 1000, default 20." },
      },
      required: [],
    },
  },
  {
    name: "get_liquidation_summary",
    description:
      "Liquidation totals in USD for a window: number of events, long side, short side and total, plus per-minute " +
      "rows (at most 120 points, newest first). Default window: last 60 minutes, all exchanges and coins.",
    inputSchema: {
      type: "object",
      properties: { symbol: SYMBOL, exchange: EXCHANGE, minutes: MINUTES, from_ms: FROM, to_ms: TO },
      required: [],
    },
  },
  {
    name: "get_coverage",
    description:
      "What the API holds: first and last stored event, approximate number of events, per-exchange totals for the " +
      "last 24 hours, and the limits of the current plan.",
    inputSchema: { type: "object", properties: {}, required: [] },
  },
  {
    name: "get_plan",
    description:
      "Plan and limits of the API key in use: requests per minute and history window, with links to the account and pricing.",
    inputSchema: { type: "object", properties: {}, required: [] },
  },
];

function clip(n, dflt, min, max) {
  const v = Number(n);
  if (!Number.isFinite(v)) return dflt;
  return Math.min(max, Math.max(min, Math.round(v)));
}

/** Window from minutes/from_ms/to_ms; default: the last 60 minutes. */
function windowOf(args, now = Date.now()) {
  const to = Number.isFinite(Number(args.to_ms)) ? Number(args.to_ms) : now;
  let from = Number(args.from_ms);
  if (!Number.isFinite(from)) from = to - clip(args.minutes, 60, 1, MAX_WINDOW_MIN) * 60_000;
  if (from >= to) throw new ApiError(400, "invalid_parameter", "from_ms must be earlier than to_ms");
  return { from, to };
}

async function toolLiquidations(args) {
  const cfg = config({ client: "mcp" });
  const w = windowOf(args);
  const limit = clip(args.limit, 20, 1, 1000);
  const body = await api(cfg, "/api/v1/liquidations", {
    symbol: args.symbol,
    exchange: args.exchange,
    side: args.side,
    min_vol: args.min_usd,
    f: w.from,
    t: w.to,
    limit,
  });
  const events = body.data.map((e) => ({ time: iso(e.ts), ts: e.ts, ...e }));
  const head = `${events.length} liquidation events, newest first, ${iso(w.from)} to ${iso(w.to)} UTC, plan ${body.meta.plan}.`;
  return `${head}\n${JSON.stringify({ events, note: "qty in base coin, price and USD values as numbers, partial = the exchange reported only part" })}`;
}

async function toolSummary(args) {
  const cfg = config({ client: "mcp" });
  const w = windowOf(args);
  const rows = [];
  let t = w.to;
  for (let page = 0; page < 10; page++) {
    const body = await api(cfg, "/api/v1/agg/1m", { symbol: args.symbol, exchange: args.exchange, f: w.from, t, limit: 1000 });
    if (!body.data.length) break;
    rows.push(...body.data);
    if (body.data.length < 1000) break;
    t = body.data[body.data.length - 1].m;
  }
  const totals = rows.reduce(
    (a, r) => ({ events: a.events + r.cnt, long_usd: a.long_usd + r.long_usd, short_usd: a.short_usd + r.short_usd, total_usd: a.total_usd + r.vol_usd }),
    { events: 0, long_usd: 0, short_usd: 0, total_usd: 0 },
  );
  const step = Math.max(1, Math.ceil(rows.length / MAX_POINTS));
  const points = rows.filter((_, i) => i % step === 0).slice(0, MAX_POINTS).map((r) => ({
    time: iso(r.m),
    events: r.cnt,
    long_usd: r.long_usd,
    short_usd: r.short_usd,
    total_usd: r.vol_usd,
  }));
  const out = {
    window: { from: iso(w.from), to: iso(w.to), minutes: Math.round((w.to - w.from) / 60_000) },
    symbol: args.symbol ? String(args.symbol).toUpperCase() : null,
    exchange: args.exchange ? String(args.exchange).toLowerCase() : null,
    totals,
    totals_text: `${usd(totals.long_usd)} long, ${usd(totals.short_usd)} short, ${usd(totals.total_usd)} total, ${totals.events} events`,
    rows: rows.length,
    points_every_minutes: step,
    data: points,
  };
  return JSON.stringify(out);
}

async function toolCoverage() {
  const cfg = config({ client: "mcp" });
  const m = await api(cfg, "/api/v1/meta");
  return JSON.stringify({
    plan: m.plan,
    depth: { first: iso(m.depth.from), last: iso(m.depth.to), about_events: m.depth.events },
    exchanges_24h: m.exchanges_24h.map((e) => ({ exchange: e.exchange, events: e.cnt, usd: e.vol })),
    limits: m.limits,
    docs: DOCS_URL,
  });
}

async function toolPlan() {
  const cfg = config({ client: "mcp" });
  const m = await api(cfg, "/api/v1/meta");
  const lim = m.limits;
  return JSON.stringify({
    plan: m.plan,
    limits: {
      requests_per_minute: lim.rate_per_min,
      history: lim.history_window_ms ? `${Math.round(lim.history_window_ms / 3_600_000)} hours` : "full, since November 2023",
    },
    account: ACCOUNT_URL,
    plans: PRICING_URL,
  });
}

const HANDLERS = {
  get_liquidations: toolLiquidations,
  get_liquidation_summary: toolSummary,
  get_coverage: toolCoverage,
  get_plan: toolPlan,
};

function text(s) {
  return { content: [{ type: "text", text: s }] };
}

function errorText(e) {
  if (e instanceof ApiError && e.code === "missing_key") {
    return text(
      `No API key. Set LIQUIDATIONS_API_KEY in the env of this MCP server (free key: ${ACCOUNT_URL}).`,
    );
  }
  if (e instanceof ApiError) return text(`API error ${e.code}: ${e.message}. ${e.hint ?? ""}`.trim());
  if (e instanceof NetworkError) return text(`Cannot reach the API: ${e.message}.`);
  return text(`Error: ${e?.message ?? e}`);
}

async function callTool(name, args) {
  const fn = HANDLERS[name];
  if (!fn) throw new Error(`unknown tool: ${name}`);
  return text(await fn(args ?? {}));
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const s = line.trim();
  if (!s) return;
  let msg;
  try {
    msg = JSON.parse(s);
  } catch {
    return; // not JSON: ignored, the client may send noise
  }
  const { id, method, params } = msg ?? {};
  const reply = (result) => send({ jsonrpc: "2.0", id, result });
  const fail = (code, message) => send({ jsonrpc: "2.0", id, error: { code, message } });
  if (method === "initialize") {
    return reply({
      protocolVersion: params?.protocolVersion ?? "2025-03-26",
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: SERVER_NAME, version: VERSION },
      instructions:
        "Liquidation data from 10 exchanges. Call get_coverage once to learn the plan limits. " +
        "Amounts are USD, times are UTC ISO strings, events are newest first.",
    });
  }
  if (method === "notifications/initialized" || method === "initialized") return; // notification: no answer
  if (method === "ping") return reply({});
  if (method === "tools/list") return reply({ tools: TOOLS });
  if (method === "tools/call") {
    return callTool(params?.name, params?.arguments).then(
      (result) => reply(result),
      (e) => reply({ ...errorText(e), isError: true }),
    );
  }
  if (id !== undefined && id !== null) fail(-32601, `method not found: ${method}`);
});
rl.on("close", () => process.exit(0));
process.on("uncaughtException", (e) => {
  process.stderr.write(`liquidations-mcp: ${e?.stack ?? e}\n`);
  process.exit(1);
});
