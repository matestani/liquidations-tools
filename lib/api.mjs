/**
 * Copyright 2026 liquidations.dev, MIT licence (see LICENSE).
 * Shared client for the liquidations.dev REST API (https://liquidations.dev/en/api).
 * No dependencies, Node >= 18. Used by the CLI (bin/cli.mjs) and the MCP server (bin/mcp.mjs).
 */

export const DEFAULT_URL = "https://stream.liquidations.dev";
export const DOCS_URL = "https://liquidations.dev/en/api";
export const ACCOUNT_URL = "https://liquidations.dev/en/account";
export const PRICING_URL = "https://liquidations.dev/en/pricing";

/** What to do next for every error code of the API. */
const HINTS = {
  missing_key: `Set LIQUIDATIONS_API_KEY or pass --key. A free key: ${ACCOUNT_URL}`,
  invalid_key: `Check the key in the account: ${ACCOUNT_URL}`,
  revoked: "This key was rotated or revoked. Use the current key from the account.",
  plan_window: `The free plan covers the last 24 hours. Ask for a later window or upgrade: ${PRICING_URL}`,
  rate_limited: "Wait a minute or make fewer requests. The limit of the plan is in the coverage call.",
  ip_blocked: "Too many requests with invalid keys from this address. Try again in an hour with a valid key.",
  invalid_parameter: "Fix the query parameters (see the message).",
};

/** API answered with an error status. */
export class ApiError extends Error {
  constructor(status, code, message) {
    super(message || code);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.hint = HINTS[code] ?? (status >= 500 ? "The server has a problem. Try again in a minute." : "");
  }
}

/** The server could not be reached (DNS, connection, timeout). */
export class NetworkError extends Error {
  constructor(message) {
    super(message);
    this.name = "NetworkError";
  }
}

/**
 * Settings from options and environment:
 *   LIQUIDATIONS_API_KEY  the key of the account (liq_…)
 *   LIQUIDATIONS_API_URL  base URL, default https://stream.liquidations.dev
 */
export function config(opts = {}) {
  const key = String(opts.key ?? process.env.LIQUIDATIONS_API_KEY ?? "").trim();
  const baseUrl = String(opts.url ?? process.env.LIQUIDATIONS_API_URL ?? DEFAULT_URL).replace(/\/+$/, "");
  const client = String(opts.client ?? "cli").toLowerCase();
  const timeoutMs = Number(opts.timeoutMs ?? 15_000);
  return { key, baseUrl, client, timeoutMs };
}

/**
 * GET `path` with query `params` (empty values are skipped). Returns the parsed JSON body.
 * Throws ApiError for 4xx/5xx and NetworkError when the server is unreachable.
 */
export async function api(cfg, path, params = {}) {
  if (!cfg.key) {
    throw new ApiError(401, "missing_key", "X-API-Key header is required");
  }
  const url = new URL(cfg.baseUrl + path);
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === "") continue;
    url.searchParams.set(k, String(v));
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), cfg.timeoutMs);
  let res;
  try {
    res = await fetch(url, {
      headers: { "X-API-Key": cfg.key, "X-Client": cfg.client, Accept: "application/json" },
      signal: ctrl.signal,
    });
  } catch (e) {
    const why = e?.name === "AbortError" ? `timeout after ${cfg.timeoutMs} ms` : (e?.cause?.code ?? e?.message ?? String(e));
    throw new NetworkError(`cannot reach ${url.origin}: ${why}`);
  } finally {
    clearTimeout(timer);
  }
  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  if (!res.ok) {
    const d = body?.detail;
    if (d && typeof d === "object" && !Array.isArray(d) && d.error) {
      throw new ApiError(res.status, String(d.error), String(d.message ?? ""));
    }
    if (Array.isArray(d)) {
      const what = d.map((x) => `${(x.loc ?? []).join(".")}: ${x.msg}`).join("; ");
      throw new ApiError(res.status, "invalid_parameter", `invalid parameter: ${what}`);
    }
    throw new ApiError(res.status, `http_${res.status}`, text.slice(0, 200) || res.statusText);
  }
  return body;
}

/** Milliseconds from a number, an ISO string or a relative value like 15m, 2h, 7d. */
export function parseTime(v, now = Date.now()) {
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v === "number" && Number.isFinite(v)) return v;
  const s = String(v).trim();
  if (/^\d+$/.test(s)) return Number(s);
  const rel = s.match(/^(\d+(?:\.\d+)?)\s*(m|min|minutes?|h|hours?|d|days?)$/i);
  if (rel) {
    const n = Number(rel[1]);
    const unit = rel[2].toLowerCase();
    const ms = unit.startsWith("m") ? 60_000 : unit.startsWith("h") ? 3_600_000 : 86_400_000;
    return now - Math.round(n * ms);
  }
  const t = Date.parse(s);
  if (Number.isFinite(t)) return t;
  throw new UsageError(`cannot parse time "${v}": use ms epoch, ISO date or 15m / 2h / 7d`);
}

/** Wrong command line. */
export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = "UsageError";
  }
}

/** `--key value`, `--key=value`, `--flag` and positionals. */
export function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      args._.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq > 0) {
        args[a.slice(2, eq)] = a.slice(eq + 1);
      } else if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) {
        args[a.slice(2)] = argv[++i];
      } else {
        args[a.slice(2)] = true;
      }
    } else {
      args._.push(a);
    }
  }
  return args;
}

const nf = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const nf2 = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** 1234567.8 -> "$1.23M"; 1234.5 -> "$1,235"; null -> "-" */
export function usd(v) {
  if (v === null || v === undefined || !Number.isFinite(Number(v))) return "-";
  const n = Number(v);
  if (Math.abs(n) >= 1e9) return `$${(n / 1e9).toFixed(2)}B`;
  if (Math.abs(n) >= 1e6) return `$${(n / 1e6).toFixed(2)}M`;
  if (Math.abs(n) >= 1e4) return `$${(n / 1e3).toFixed(1)}K`;
  return `$${nf.format(Math.round(n))}`;
}

export function num(v) {
  return v === null || v === undefined ? "-" : nf.format(Number(v));
}

export function num2(v) {
  return v === null || v === undefined ? "-" : nf2.format(Number(v));
}

/** ms epoch -> "2026-12-04T14:20:08Z" (seconds) */
export function iso(ms) {
  return new Date(Number(ms)).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** ms epoch -> "2026-12-04 14:20:08" in UTC */
export function utc(ms) {
  return iso(ms).replace("T", " ");
}

/** String with at least `n` columns. */
export function pad(s, n) {
  const str = String(s);
  return str.length >= n ? str : str + " ".repeat(n - str.length);
}
