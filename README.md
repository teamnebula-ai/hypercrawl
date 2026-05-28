# HyperCrawl

Self-hosted, cookie-aware web-automation engine. Turns any website into callable MCP tools
(DOM-selector based), runs them headlessly with stealth on our own servers, and pulls live
auth cookies on-demand from a real logged-in browser. Internal NEB tool — works alongside Apify.

Status: Phase 3 complete — WS bridge + Chrome MV3 Collector + on-demand cookie sync (CLI `cookies sync`, MCP `hypercrawl_cookie_sync`). See `docs/USAGE.md`. Phase 4 (neb-server runtime) in `docs/superpowers/plans/`.
