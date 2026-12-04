#!/usr/bin/env node
/**
 * Smoke test: CLI commands and one MCP stdio session against a live API.
 *   LIQUIDATIONS_API_KEY=liq_… LIQUIDATIONS_API_URL=http://127.0.0.1:9477 npm test
 * Exit code 1 when a check fails.
 */
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const KEY = process.env.LIQUIDATIONS_API_KEY ?? "";
const URL_ = process.env.LIQUIDATIONS_API_URL ?? "https://stream.liquidations.dev";
const CLI = fileURLToPath(new URL("../bin/cli.mjs", import.meta.url));
const MCP = fileURLToPath(new URL("../bin/mcp.mjs", import.meta.url));

if (!KEY) {
  console.error("Set LIQUIDATIONS_API_KEY before running the checks.");
  process.exit(2);
}

let failed = 0;
function check(name, cond, extra = "") {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${extra ? "   " + extra : ""}`);
}

function run(args, env = {}) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, args, { env: { ...process.env, ...env } });
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("close", (code) => resolve({ code, out, err }));
  });
}

// ---- CLI ----
let r = await run([CLI, "recent", "--symbol", "BTC", "--limit", "3"]);
check("cli recent --symbol BTC", r.code === 0 && /\d+ events, newest first, BTC/.test(r.out), r.err.slice(0, 200));

r = await run([CLI, "summary", "--minutes", "30", "--limit", "5"]);
check("cli summary --minutes 30", r.code === 0 && r.out.includes("Liquidation totals, 30 minutes"), r.err.slice(0, 200));

r = await run([CLI, "coverage", "--json"]);
let cov = null;
try {
  cov = JSON.parse(r.out);
} catch {}
check("cli coverage --json", r.code === 0 && cov?.exchanges_24h?.length > 0, r.err.slice(0, 200));

r = await run([CLI, "whoami"]);
check("cli whoami", r.code === 0 && /\nplan \w+\n/.test(r.out), r.err.slice(0, 200));

r = await run([CLI, "recent", "--bogus"]);
check("cli unknown option exits 1", r.code === 1);

r = await run([CLI, "recent"], { LIQUIDATIONS_API_KEY: "liq_wrong" });
check("cli wrong key exits 2 (invalid_key)", r.code === 2 && r.err.includes("invalid_key"), r.err.slice(0, 120));

r = await run([CLI, "recent"], { LIQUIDATIONS_API_URL: "http://127.0.0.1:9" });
check("cli unreachable server exits 3", r.code === 3);

// ---- MCP over stdio ----
function session(args) {
  const child = spawn(process.execPath, args, { env: { ...process.env, LIQUIDATIONS_API_KEY: KEY, LIQUIDATIONS_API_URL: URL_ } });
  const replies = [];
  let buf = "";
  child.stdout.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line) replies.push(JSON.parse(line));
    }
  });
  child.stderr.on("data", () => {});
  function ask(msg) {
    const before = replies.length;
    child.stdin.write(JSON.stringify(msg) + "\n");
    return new Promise((resolve) => {
      const started = Date.now();
      const tick = () => {
        const got = replies.slice(before).find((x) => x.id === msg.id);
        if (got) return resolve(got);
        if (Date.now() - started > 20000) return resolve(null);
        setTimeout(tick, 50);
      };
      tick();
    });
  }
  return { ask, close: () => child.stdin.end() };
}

const s = session([MCP]);
const init = await s.ask({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "0" } } });
check("mcp initialize", init?.result?.serverInfo?.name === "liquidations-dev" && typeof init?.result?.protocolVersion === "string");

s.ask({ jsonrpc: "2.0", method: "notifications/initialized" }); // notification: no reply expected

const list = await s.ask({ jsonrpc: "2.0", id: 2, method: "tools/list" });
const names = (list?.result?.tools ?? []).map((t) => t.name).sort().join(",");
check("mcp tools/list has 4 tools", names === "get_coverage,get_liquidation_summary,get_liquidations,get_plan", names);

const coverage = await s.ask({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_coverage", arguments: {} } });
const covText = coverage?.result?.content?.[0]?.text ?? "";
let cov2 = null;
try {
  cov2 = JSON.parse(covText);
} catch {}
check("mcp get_coverage", !coverage?.result?.isError && cov2?.exchanges_24h?.length > 0, covText.slice(0, 120));

const summary = await s.ask({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "get_liquidation_summary", arguments: { minutes: 15 } } });
const sumText = summary?.result?.content?.[0]?.text ?? "";
let sum = null;
try {
  sum = JSON.parse(sumText);
} catch {}
check("mcp get_liquidation_summary", !summary?.result?.isError && sum?.window?.minutes === 15, sumText.slice(0, 160));

const events = await s.ask({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "get_liquidations", arguments: { symbol: "BTC", limit: 3 } } });
const evText = events?.result?.content?.[0]?.text ?? "";
check("mcp get_liquidations BTC", !events?.result?.isError && /\d+ liquidation events/.test(evText), evText.slice(0, 120));

const bad = await s.ask({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "nope", arguments: {} } });
check("mcp unknown tool -> isError", bad?.result?.isError === true);
s.close();

const c = session([CLI, "mcp"]);
const init2 = await c.ask({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "0" } } });
check("cli `mcp` subcommand starts the server", init2?.result?.serverInfo?.name === "liquidations-dev");
c.close();

console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
process.exit(failed ? 1 : 0);
