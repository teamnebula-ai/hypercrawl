# API, identity and persistence

## MCP and REST

[createServer](../packages/mcp-server/src/index.ts) registers the MCP tools. The surface includes crawl/data/acquire, discovery and site crawling, tool generation/extraction, platform operations, browser sessions, auth/accounts, and run/dataset/schedule/webhook controls. Availability depends on the supplied dependencies. Use `hypercrawl_setup` and the entrypoint's capability report to inspect configuration; a registered name alone does not prove its prerequisites work.

The [REST facade](../packages/mcp-server/src/rest-facade.ts) uses the `/v1` prefix:

| Route | Purpose |
| --- | --- |
| `GET /v1/healthz` | Process liveness |
| `GET /v1/health` | Configured readiness report |
| `GET /v1/openapi.json` | REST contract |
| `POST /v1/crawl` | Rendered page content |
| `POST /v1/acquire` | Data acquisition ladder |
| `POST /v1/search` | Search results |
| `POST /v1/instagram/discover` | Instagram discovery |
| `GET/POST/DELETE /v1/accounts` | Account metadata and import/delete operations |
| `GET/POST/DELETE /v1/sessions` | Authenticated session operations |

REST accepts the HyperCrawl API key in `x-api-key` or bearer authorization, with `x-api-key` taking precedence. Protected routes resolve the key and check the route's permission scope. An empty permission list means full access. Health and OpenAPI endpoints are open. The auth-disabled REST bypass requires a loopback peer.

For HTTP MCP, the [auth gate](../packages/cli/src/auth-gate.ts) resolves an `hc_` API key to tenant/user identity and checks MCP permission. A shared service token uses service identity. Firebase callers require server-side tenant resolution. The [tenant context](../packages/mcp-server/src/tenant-context.ts) carries authenticated tenant identity through asynchronous work; the dependency getter reads that context before its process default. Local CLI/stdio operations without request context use the configured default tenant.

## PostgreSQL model

The [schema](../packages/db/src/schema.ts) defines **15 tables** in the `hypercrawl` namespace:

| SQL table | Role |
| --- | --- |
| `tenants` | Tenant identity |
| `users` | User-to-tenant membership |
| `api_keys` | Hashed credentials, scopes and ownership |
| `registry_entries` | Reusable generated extraction tools |
| `request_log` | Request observations |
| `sessions` | Encrypted browser authentication state |
| `capability_memory` | Acquisition rung outcomes |
| `crawl_snapshots` | Change-tracking baselines |
| `platform_accounts` | Pooled platform accounts and proxy/health metadata |
| `runs` | Queued execution and run state |
| `datasets` | Run output collections |
| `dataset_items` | Items within a dataset |
| `schedules` | Scheduled run configuration |
| `webhooks` | Delivery subscriptions |
| `webhook_deliveries` | Durable delivery outbox and attempts |

The [registry package](../packages/registry/src/index.ts) supplies stores with tenant-scoped operations. Run workers and webhook delivery wiring live in [run-wiring.ts](../packages/mcp-server/src/run-wiring.ts). Migration procedures and role requirements belong to the [root database guidance](../README.md).

[Session encryption](../packages/registry/src/crypto.ts) uses AES-256-GCM and a `SESSION_ENC_KEY` that decodes to 32 bytes, supplied as hex or base64. Preserve that key across service updates to retain access to encrypted state. Keep cookie values and credential blobs out of logs, exports and PR bodies.

## Operational evidence

`/v1/healthz` establishes that the process answers. `/v1/health` assesses configured subsystems and can report unknown status when observations are absent. Verify an authenticated request, its output and the running revision to assess the requested data path. Health does not prove provider authentication, a complete connection export or scheduled execution.
