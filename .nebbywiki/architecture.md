# Architecture and acquisition

HyperCrawl separates browser/network work, model orchestration and persistence. The [root package](../package.json) lists npm workspaces under `packages/*`.

| Package | Responsibility |
| --- | --- |
| `core` | Browser backends, rendered fetches, extraction, data waterfall, traversal and acquisition budgets |
| `agent` | DOM tool loop, guards, set-of-marks, vision transports and application execution |
| `bridge` | Collector WebSocket requests and cookie synchronization |
| `toolgen` | Model-backed generation of reusable extraction templates |
| `platforms` | Provider registry, platform capabilities and account pool |
| `db` | PostgreSQL schema and database connection boundary |
| `registry` | Tenant-scoped tools, sessions, accounts, runs, datasets, schedules and delivery stores |
| `shared` | Environment configuration and capability reporting |
| `mcp-server` | Tool registration, injected dependencies, request context and REST facade |
| `cli` | Local commands and serving-process resource ownership |
| `hypercrawl-mcp` | Installable stdio MCP executable |

Inspect [MCP dependency construction](../packages/mcp-server/src/deps.ts) before assuming an entrypoint has a capability. Both serving and stdio entrypoints use `buildServerDeps`; serving can supply session-aware rendering, cookie sources and auth/account handlers. The generator requires a configured model client. A registry object binds the database when an operation touches persistence.

## Acquisition ladder

The [core acquisition engine](../packages/core/src/acquire.ts) executes injected rungs under a USD and slot-seconds budget. The [MCP acquisition adapter](../packages/mcp-server/src/acquire-tool.ts) assembles available rungs:

| Tier | Attempt |
| --- | --- |
| 0/1 | API replay, hydration and the data waterfall |
| 2 | Learned extraction tool |
| 3 | DOM agent |
| 4 | Set-of-marks agent |
| 5 | Vision loop |
| 6 | Domain specialist |

Rungs depend on their injected runner and configuration. Capability memory can select a previously successful starting tier; without that store, cold-start heuristics choose the starting point. Memory failures do not abort acquisition. The core checks USD and slot-seconds budgets between attempts. The MCP adapter forwards the remaining USD cap to DOM and vision runners; it does not convert remaining slot seconds into a runner timeout.

A data intent needs usable data. Markdown boilerplate or a payload that misses the requested `needle` cannot satisfy it. The outcome carries attempt information, cost, slot seconds and a blocked reason when the ladder cannot meet the intent. Slot seconds measure agent usage, so do not interpret that field as wall-clock latency.

The rendered-fetch recovery pipeline in [deps.ts](../packages/mcp-server/src/deps.ts) operates beneath this ladder: it can use a matching platform provider, browser rendering, a configured residential proxy and a configured unblocker. Its block detection and retry conditions differ from acquisition's data-success predicate.

## Model boundaries

[DOM provider resolution](../packages/agent/src/provider.ts) accepts Anthropic, Hermes or auto. Hermes/auto require `HERMES_LLM_URL`; auto includes a local Claude CLI fallback. The remote shim may implement its own provider chain.

The MCP server resolves `HYPERCRAWL_VISION_PROVIDER` for both set-of-marks and vision. Explicit `anthropic`, `claude-cli`, `hermes` or `shim` pins override DOM configuration. Hermes/shim require a URL; a missing URL or unknown pin resolves to Anthropic. An unset pin inherits DOM Hermes/auto when its URL exists. CLI uses local transports; shim uses remote transport with latched local CLI fallback. Native Hermes vision keeps its own loop. See [server routing](../packages/mcp-server/src/index.ts) and [.env.example](../.env.example).

These selectors describe source behavior. Verify endpoint credentials, model availability and CLI authentication on the host that runs a request.
