# HyperCrawl

Self-hosted, cookie-aware web-automation engine. Turns any website into callable MCP tools
(DOM-selector based), runs them headlessly with stealth on our own servers, and pulls live
auth cookies on-demand from a real logged-in browser. Internal NEB tool — works alongside Apify.

Status: Phase 4 complete — HTTP MCP transport, ProxyPool, Apify fallback adapter, `systemd --user` deploy on neb-server. All four phases shipped. See `docs/USAGE.md` and `deploy/README.md`.
