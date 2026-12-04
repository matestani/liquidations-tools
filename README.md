# liquidations-dev

CLI and MCP server for the [liquidations.dev](https://liquidations.dev?utm_source=github) API. Crypto liquidation events and minute totals in USD from 10 exchanges, with history since November 2023.

[Website](https://liquidations.dev?utm_source=github) · [npm](https://www.npmjs.com/package/liquidations-dev) · [REST API](https://liquidations.dev/en/api?utm_source=github) · [Plans](https://liquidations.dev/en/pricing?utm_source=github)

One npm package, two binaries, zero dependencies, Node 18 or newer.

```bash
export LIQUIDATIONS_API_KEY=liq_…
npx liquidations-dev recent --symbol BTC --limit 5
npx liquidations-dev summary --minutes 60
npx liquidations-dev mcp   # MCP server over stdio
```

## API keys

Every call needs a key from [liquidations.dev/en/account](https://liquidations.dev/en/account?utm_source=github). The free plan allows 5 requests per minute and the last 24 hours of history. Paid plans raise both limits, see [pricing](https://liquidations.dev/en/pricing?utm_source=github).

```bash
export LIQUIDATIONS_API_KEY=liq_…
```

`npx liquidations-dev mcp` starts the MCP server over stdio; a global install also provides the shorter `liquidations-mcp` binary.

## CLI

Install it globally with `npm i -g liquidations-dev`, or run it through npx.

```bash
liquidations-dev recent --symbol BTC --limit 5
liquidations-dev recent --exchange binance --side long --min-usd 1000000 --minutes 60
liquidations-dev summary --minutes 60
liquidations-dev summary --symbol ETH --exchange bybit --from 2026-12-01T00:00:00Z --to 2026-12-02T00:00:00Z --limit 1440
liquidations-dev coverage
liquidations-dev whoami
liquidations-dev help
```

| Command | What it does |
| --- | --- |
| `recent` | Latest liquidation events, newest first |
| `summary` | USD totals per minute for a window, default: the last 60 minutes |
| `coverage` | History depth, 24h totals per exchange, limits of the plan |
| `whoami` | Plan and limits of the current key |
| `help`, `version` | Usage text and package version |

Options of `recent`: `--symbol BTC` (base coin, `BTC` and `BTCUSDT` both work), `--exchange binance`, `--side long` or `short`, `--min-usd 100000`, `--from` and `--to` (ms epoch, ISO date or relative like `15m`, `2h`, `7d`), `--limit 20` (1 to 1000).

Options of `summary`: `--symbol`, `--exchange`, `--minutes 60` (length of the window), `--from` and `--to` instead of `--minutes`, `--limit 60` (rows to list, newest first; totals cover the whole window).

Common options: `--key liq_…`, `--url` (default `https://stream.liquidations.dev`), `--json` (print the JSON of the API as is), `-h`.

Environment: `LIQUIDATIONS_API_KEY` (the key), `LIQUIDATIONS_API_URL` (base URL, optional).

Exit codes: 0 ok, 1 wrong command line, 2 API error (the message names the code, for example `rate_limited`), 3 server unreachable.

`summary` fetches the whole window in pages of 1000 minutes and makes one API request per page. The window is capped at 10,000 minutes.

## MCP server

`liquidations-dev mcp` (or `liquidations-mcp` after a global install) speaks the Model Context Protocol over stdio. It exposes four read-only tools and works with any client that supports stdio servers. The key is read from `LIQUIDATIONS_API_KEY`.

Claude Code:

```bash
claude mcp add liquidations -e LIQUIDATIONS_API_KEY=liq_… -- npx --yes liquidations-dev mcp
```

Claude Desktop, Cursor, Windsurf and other clients with a JSON config: add this block to the config file of your client (`claude_desktop_config.json`, `.cursor/mcp.json`, `.mcp.json`).

```json
{
  "mcpServers": {
    "liquidations": {
      "command": "npx",
      "args": ["--yes", "liquidations-dev", "mcp"],
      "env": { "LIQUIDATIONS_API_KEY": "liq_…" }
    }
  }
}
```

| Tool | What it returns | Parameters |
| --- | --- | --- |
| `get_liquidations` | Latest events, newest first: time, exchange, symbol, side, price, qty, USD value, completeness | `symbol`, `exchange`, `side`, `min_usd`, `minutes` (default 60), `from_ms`, `to_ms`, `limit` (default 20, max 1000) |
| `get_liquidation_summary` | Totals for a window (events, long, short, total in USD) and up to 120 per-minute points | `symbol`, `exchange`, `minutes` (default 60), `from_ms`, `to_ms` |
| `get_coverage` | First and last stored event, number of events, 24h totals per exchange, limits of the plan | none |
| `get_plan` | Plan and limits of the key, links to the account and pricing | none |

Amounts are USD, times are UTC ISO strings, `qty` is in the base coin. A failed call returns text with `isError: true`; a missing key says so in that text.

## Limits

Limits follow the plan of the key. Free: 5 requests per minute, last 24 hours. Data: 120 per minute. Stream: 300 per minute. Business: 1200 per minute. Paid plans include the full history since November 2023. Current prices are on the [pricing page](https://liquidations.dev/en/pricing?utm_source=github).

## Repository layout

```
bin/cli.mjs     CLI, installed as liquidations-dev (`liquidations-dev mcp` starts the server)
bin/mcp.mjs     MCP server, installed as liquidations-mcp
lib/api.mjs     HTTP client, argument parsing, formatting
test/smoke.mjs  CLI and MCP checks against a live API
server.json     Manifest for the MCP Registry
```

Run the checks against a dev instance:

```bash
LIQUIDATIONS_API_KEY=liq_… LIQUIDATIONS_API_URL=http://127.0.0.1:9477 npm test
```

## License

MIT
