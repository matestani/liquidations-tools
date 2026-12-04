#!/usr/bin/env node
/**
 * Copyright 2026 liquidations.dev, MIT licence (see LICENSE).
 * liquidations-dev: command line client for the liquidations.dev API.
 * Crypto liquidation events and minute aggregates from 10 exchanges.
 * No dependencies, Node >= 18. Docs: https://liquidations.dev/en/api
 *
 *   export LIQUIDATIONS_API_KEY=liq_…
 *   liquidations-dev recent --symbol BTC --limit 5
 *   liquidations-dev summary --minutes 60
 *   liquidations-dev coverage
 */
import { readFileSync } from "node:fs";
import {
  ACCOUNT_URL,
  DOCS_URL,
  PRICING_URL,
  ApiError,
  NetworkError,
  UsageError,
  api,
  config,
  iso,
  num,
  num2,
  pad,
  parseArgs,
  parseTime,
  usd,
} from "../lib/api.mjs";

const VERSION = (() => {
  try {
    return JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
  } catch {
    return "0.0.0";
  }
})();

const HELP = `liquidations.dev CLI ${VERSION}: crypto liquidation events and minute aggregates from 10 exchanges

Usage: liquidations-dev <command> [options]

Commands:
  recent      Latest liquidation events, newest first
  summary     USD totals per minute for a window (default: last 60 minutes)
  coverage    History depth, 24h totals per exchange, limits of the plan
  whoami      Plan and limits of the current key
  mcp         Start the MCP server over stdio (same as the liquidations-mcp binary)
  help        This text
  version     Print the version

Options for recent:
  --symbol BTC        Base coin: BTC or BTCUSDT both work
  --exchange binance  binance, bybit, okx, bitget, gate, hyperliquid, htx, lighter, aster, bitfinex
  --side long         long or short
  --min-usd 100000    Minimum USD value of an event
  --from, --to        ms epoch, ISO date or relative (15m, 2h, 7d); default: the whole plan window
  --limit 20          Number of events, 1..1000

Options for summary:
  --symbol, --exchange  Scope, default: all exchanges and coins
  --minutes 60          Length of the window, default 60 (free keys: at most 1440)
  --from, --to          Window instead of --minutes
  --limit 60            Minutes to list, newest first, 1..1000; totals cover the whole window

Common options:
  --key liq_…          API key (default: LIQUIDATIONS_API_KEY)
  --url URL            API base URL (default: LIQUIDATIONS_API_URL or https://stream.liquidations.dev)
  --json               Print the JSON of the API as is
  -h, --help           Help

Exit codes: 0 ok, 1 wrong command line, 2 API error, 3 server unreachable.
Docs: ${DOCS_URL}`;

function intOpt(v, dflt, min, max, name) {
  if (v === undefined || v === true) {
    if (v === true) throw new UsageError(`--${name} needs a number`);
    return dflt;
  }
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new UsageError(`--${name} must be an integer from ${min} to ${max}`);
  }
  return n;
}

function scope(symbol, exchange) {
  const parts = [];
  if (symbol) parts.push(symbol.toUpperCase());
  if (exchange) parts.push(exchange.toLowerCase());
  return parts.length ? parts.join(" on ") : "all exchanges and coins";
}

/** A string option: undefined when absent, a usage error when given without a value. */
function str(v, name) {
  if (v === undefined) return undefined;
  if (v === true) throw new UsageError(`--${name} needs a value`);
  return String(v);
}

const COMMON_OPTIONS = ["key", "url", "json"];
const OPTIONS = {
  recent: ["symbol", "exchange", "side", "min-usd", "from", "to", "limit"],
  summary: ["symbol", "exchange", "minutes", "from", "to", "limit"],
  coverage: [],
  whoami: [],
  mcp: [],
};

function checkOptions(cmd, args) {
  if (args._.length > 1) throw new UsageError(`unexpected argument "${args._[1]}" after ${cmd}`);
  const allowed = new Set([...COMMON_OPTIONS, ...OPTIONS[cmd]]);
  for (const k of Object.keys(args)) {
    if (k !== "_" && !allowed.has(k)) throw new UsageError(`unknown option "--${k}" for ${cmd}`);
  }
}

/** All minute rows of a window, newest first. The API returns at most 1000 rows per call. */
async function summaryRows(cfg, symbol, exchange, fromMs, toMs, cap) {
  const rows = [];
  let t = toMs;
  for (let page = 0; page < 10; page++) {
    const body = await api(cfg, "/api/v1/agg/1m", { symbol, exchange, f: fromMs, t, limit: 1000 });
    if (!body.data.length) break;
    rows.push(...body.data);
    if (body.data.length < 1000 || rows.length >= cap) break;
    t = body.data[body.data.length - 1].m; // next page ends where the oldest row starts
  }
  return rows.slice(0, cap);
}

function windowFromArgs(args, dfltMinutes, maxMinutes) {
  const now = Date.now();
  const to = parseTime(args.to, now) ?? now;
  let from = parseTime(args.from, now);
  if (from === undefined) {
    const minutes = intOpt(args.minutes, dfltMinutes, 1, maxMinutes, "minutes");
    from = to - minutes * 60_000;
  }
  if (from >= to) throw new UsageError("the window is empty: --from must be earlier than --to");
  return { from, to };
}

async function cmdRecent(args, cfg, json) {
  const limit = intOpt(args.limit, 20, 1, 1000, "limit");
  const symbol = str(args.symbol, "symbol");
  const exchange = str(args.exchange, "exchange");
  const side = str(args.side, "side");
  if (side && side !== "long" && side !== "short") throw new UsageError("--side must be long or short");
  const body = await api(cfg, "/api/v1/liquidations", {
    symbol,
    exchange,
    side,
    min_vol: str(args["min-usd"], "min-usd"),
    f: parseTime(args.from),
    t: parseTime(args.to),
    limit,
  });
  if (json) return body;
  const w = body.meta.window;
  const head = `${body.data.length} events, newest first, ${scope(symbol, exchange)}`;
  const win = `window ${iso(w.from)} .. ${iso(w.to)}, plan ${body.meta.plan}`;
  const cols = ["time (UTC)", "exchange", "symbol", "side", "price", "qty", "usd", "note"];
  const widths = [20, 11, 16, 6, 14, 14, 11];
  const line = (cells) => cells.map((c, i) => pad(c, widths[i])).join(" ").trimEnd();
  const rows = body.data.map((e) =>
    line([iso(e.ts), e.exchange, e.symbol, e.side, num2(e.price), num2(e.qty), usd(e.vol_usd), e.completeness]),
  );
  return [head, win, "", line(cols), ...rows].join("\n");
}

async function cmdSummary(args, cfg, json) {
  const { from, to } = windowFromArgs(args, 60, 100_000);
  const symbol = str(args.symbol, "symbol");
  const exchange = str(args.exchange, "exchange");
  const cap = Math.min(Math.ceil((to - from) / 60_000) + 1, 10_000);
  const rows = await summaryRows(cfg, symbol, exchange, from, to, cap);
  const totals = rows.reduce(
    (acc, r) => ({ cnt: acc.cnt + r.cnt, long: acc.long + r.long_usd, short: acc.short + r.short_usd, total: acc.total + r.vol_usd }),
    { cnt: 0, long: 0, short: 0, total: 0 },
  );
  if (json) return { window: { from, to }, rows: rows.length, totals, data: rows.slice(0, intOpt(args.limit, 60, 1, 1000, "limit")) };
  const limit = intOpt(args.limit, 60, 1, 1000, "limit");
  const minutes = Math.round((to - from) / 60_000);
  const head = `Liquidation totals, ${minutes} minutes from ${iso(from)} to ${iso(to)}, ${scope(symbol, exchange)}`;
  const sum = `events ${num(totals.cnt)}   long ${usd(totals.long)}   short ${usd(totals.short)}   total ${usd(totals.total)}`;
  const cols = ["minute (UTC)", "events", "long", "short", "total"];
  const widths = [21, 8, 11, 11, 11];
  const line = (cells) => cells.map((c, i) => pad(c, widths[i])).join(" ").trimEnd();
  const list = rows.slice(0, limit).map((r) => line([iso(r.m), num(r.cnt), usd(r.long_usd), usd(r.short_usd), usd(r.vol_usd)]));
  const more = rows.length > limit ? `\n(${rows.length - limit} more minutes, raise --limit up to 1000)` : "";
  return [head, sum, "", line(cols), ...list, more].join("\n");
}

async function cmdCoverage(args, cfg, json) {
  const m = await api(cfg, "/api/v1/meta");
  if (json) return m;
  const lim = m.limits;
  const out = [
    `plan ${m.plan}: ${num(lim.rate_per_min)} requests per minute, ${lim.history_window_ms ? `${Math.round(lim.history_window_ms / 3_600_000)} hour history window` : "full history"}`,
    `depth: ${iso(m.depth.from)} .. ${iso(m.depth.to)}, about ${num(m.depth.events)} events`,
    "last 24 hours by exchange:  events      usd",
  ];
  for (const e of m.exchanges_24h) out.push(`  ${pad(e.exchange, 22)}${pad(num(e.cnt), 12)}${usd(e.vol)}`);
  return out.join("\n");
}

async function cmdWhoami(args, cfg, json) {
  const m = await api(cfg, "/api/v1/meta");
  if (json) return { key: mask(cfg.key), plan: m.plan, limits: m.limits };
  const lim = m.limits;
  return [
    `key ${mask(cfg.key)}`,
    `plan ${m.plan}`,
    `limits: ${num(lim.rate_per_min)} requests per minute, ${lim.history_window_ms ? `${Math.round(lim.history_window_ms / 3_600_000)} hour history window` : "full history"}`,
    `account: ${ACCOUNT_URL}`,
    `plans: ${PRICING_URL}`,
  ].join("\n");
}

function mask(key) {
  return key.length > 12 ? `${key.slice(0, 4)}…${key.slice(-4)}` : "(not set)";
}

const COMMANDS = { recent: cmdRecent, summary: cmdSummary, coverage: cmdCoverage, whoami: cmdWhoami };

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0] ?? "help";
  if (cmd === "help" || args.help || args.h) {
    console.log(HELP);
    return 0;
  }
  if (cmd === "version" || args.version) {
    console.log(VERSION);
    return 0;
  }
  if (!(cmd in OPTIONS)) throw new UsageError(`unknown command "${cmd}". Commands: ${Object.keys(OPTIONS).join(", ")}.`);
  checkOptions(cmd, args);
  if (cmd === "mcp") {
    await import("./mcp.mjs"); // serves stdio until the client closes it
    return 0;
  }
  const cfg = config({ key: str(args.key, "key"), url: str(args.url, "url"), client: "cli" });
  const out = await COMMANDS[cmd](args, cfg, Boolean(args.json));
  process.stdout.write((args.json ? JSON.stringify(out, null, 2) : out) + "\n");
  return 0;
}

main().catch((e) => {
  if (e instanceof UsageError) {
    console.error(`error: ${e.message}\nRun "liquidations-dev help" for usage.`);
    process.exit(1);
  }
  if (e instanceof ApiError) {
    console.error(`error: ${e.code}: ${e.message}${e.hint ? `\n${e.hint}` : ""}`);
    process.exit(2);
  }
  if (e instanceof NetworkError) {
    console.error(`error: ${e.message}`);
    process.exit(3);
  }
  console.error(`error: ${e?.stack ?? e}`);
  process.exit(1);
});
