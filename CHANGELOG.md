# Changelog

## 0.1.0 (2026-12-04)

First release.

- CLI `liquidations-dev`: `recent`, `summary`, `coverage`, `whoami`, `mcp`, `help`, `version`; `--json`, `--key`,
  `--url`; exit codes 0 ok, 1 wrong command line, 2 API error, 3 server unreachable.
- MCP server over stdio (JSON-RPC 2.0): `get_liquidations`, `get_liquidation_summary`, `get_coverage`, `get_plan`.
  Start it with `liquidations-dev mcp` or the `liquidations-mcp` binary after a global install.
- `server.json` for the MCP Registry. Zero dependencies, Node 18 or newer.
