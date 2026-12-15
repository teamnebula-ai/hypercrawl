# @hypercrawl/router

Phase 7 P7.5: the request log, the router (v0 rules plus counts, v1 Thompson
sampling), the planner and an offline simulator. No network and no model calls.

**What runs in the server today:** only the request log. `hypercrawl_read` and
`hypercrawl_data` write one row per call. The route choosers (`chooseRoute`, set with
`HYPERCRAWL_ROUTER`) and the planner (`buildPlan`) are library functions that no
serving path calls yet, so these settings do not change how a request is served. Not
yet wired either: a router hook on `hypercrawl_act`, and proxy bytes in the logged
dollars. All router results below are from a **synthetic simulation**, not live
traffic.

## Request log

`recordOutcome(store, tenantId, input)` appends one row per routed request:

- features: host, path template, intent, auth state, page class (when known), UTC hour;
- the candidate (script or route id) that ran;
- outcome (`success`, `fail`, `needs_reauthoring`) and failure kind;
- latency in ms;
- dollars: metered proxy bytes priced at `HYPERCRAWL_PROXY_USD_PER_GB` (default 7,
  1 GB = 10^9 bytes) plus model dollars.

Stores: `MemoryRouteLogStore` (tests, single process) and `PostgresRouteLogStore`
(`hypercrawl.route_requests`, db migration 0029, tenant-scoped with FORCE RLS).
`HYPERCRAWL_ROUTER_LOG=auto|memory|postgres|off` (default auto: Postgres when
`DATABASE_URL` is set). Rows older than `HYPERCRAWL_ROUTER_LOG_RETENTION_DAYS`
(default 30; 0 keeps them forever) are deleted per tenant, at most once an hour,
after a logged call (`store.prune`).

`hypercrawl_read` and `hypercrawl_data` log every call through `logVerbCall`. The
candidate is the routed mode or action (`read:page`, `read:public`, `read:site`,
`data:get`, `data:acquire`, ...). Calls without a URL are not logged. Logging is
fire-and-forget and never changes or fails the call. Proxy bytes are not yet known
at the verb layer, so those rows carry model $ only (a reported `costUsd`).

## Router

`chooseRoute({ store, tenantId, features, candidates, priorStats?, config?, rng? })`

- **v0** (default, `HYPERCRAWL_ROUTER=v0`): the cheapest candidate with at least
  95% success over at least `HYPERCRAWL_ROUTER_MIN_RUNS` (default 10) recent runs.
  Unknown candidates (fewer runs) are explored: the least-tried first when none
  qualifies; a cheaper unknown one at a 5% rate when one does. When every candidate
  is known and none qualifies, the best observed rate wins.
- **v1** (`HYPERCRAWL_ROUTER=v1`): Thompson sampling over Beta posteriors per
  (host, template, intent, candidate), maximising
  `p - lambda * usd / 0.10` (`HYPERCRAWL_ROUTER_LAMBDA`, default 1: a success is
  worth $0.10). Pass a seeded `mulberry32` rng for reproducible decisions.
- Both never pick a candidate flagged `needs_reauthoring` (by the caller, or because
  its newest logged outcome was `needs_reauthoring`). A re-authored script should
  register under a new candidate id (version).
- `priorStats` takes capability_memory counts (`statsFromCapabilityMemory`) for
  candidates the log has not seen yet.

## Planner

`buildPlan(templateId, params)` returns a zod-validated step plan the caller runs
through the verbs. Templates:

- `single_page_read`: `read` and/or `data` on one URL (`want`: read, data or both); the
  read mode and data action are left to the caller's router.
- `action_script`: `open -> [caller: sessionId] -> author -> dry run -> [commit] -> close`.
  The commit step exists only with `confirm:true` and an `idempotencyKey`. `inputs` are
  literals; `draftInput` fills one input from a `caller_input` step named `draft`.
- `find_read_data_act`: `find (map | search | platform) -> filter -> read -> data -> [caller: draft] -> action_script`.
  For map the filter drops the seed (map lists it first even when `includePaths`
  excludes it) and keeps the first `pick` (default 1).
- `site_records`: `map -> [filter: not the seed, with includePaths] -> data each -> collect`.
- `niche_top_posts_to_post` (below).

`chainPlans(id, plans)` joins template plans into one validated plan (for example
`site_records` then `action_script`).

**`$item` on plain strings.** `hypercrawl_find action=map` returns `{urls: string[]}`.
`{$item: "."}` is the forEach item itself, so a plan iterates a list of URL strings
with `url: {$item: "."}`; other paths (`{$item: "url"}`) walk an object item. We kept
map's output as it is rather than wrapping each URL in an object: the verb's output
is what a caller sees, and a plan that names the item itself says so.

**filter** (compute op) keeps the items for which every predicate in `where` holds,
then the first `limit`. A predicate is data, never code: `{field?, equals}`,
`{field?, notEquals}`, `{field?, contains}` (case-insensitive substring), `{field?, matches}`
(case-insensitive glob: `*`, `?`; not a regular expression), `{field?, notUrl}` (host
case, a trailing slash and the fragment ignored). Without `field` the predicate tests
the item itself. `filterItems` is the reference implementation.

`niche_top_posts_to_post` iterates `find.records` (the platform search returns
`{kind, records[]}`):

`find (platform search) -> read each -> data each -> pick metrics -> rank -> [caller_input: draft] -> act: post`

The draft is a `caller_input` step: the caller's LLM writes it. The post step is
`hypercrawl_act action=apply` on the `composeUrl` param with
`profile.fields.body = {$input: "draft"}`. apply is the act verb's only
dry-run-gated commit: it fills the form and submits only on `confirm:true`, which
needs an `idempotencyKey`. Limitation: apply's deterministic field map was built
for application forms; whether it finds a given site's compose box is not tested
here (the P7.3 post scripts are the intended executor).

validatePlan checks every action against `PLAN_VERB_ACTIONS`, a copy of the verb
facades' actions (`packages/mcp-server/src/verbs-plan.test.ts` fails on drift and
parses template plans against the facade schemas). It also rejects act args the
act verb does not take, act actions that commit with no dry-run gate (click, type,
key, select, upload, download, evaluate), actions given as references, LLM-driven
actions (`data` generate/acquire, `act` agent), act content keys (text, body,
title...) at any depth that are not a literal or a caller input, and objects that
mix a `$` reference with other keys.

## Offline evaluation

`npm run eval -w @hypercrawl/router -- 5000 2026` runs the four policies on the
synthetic `DEFAULT_SCENARIO` (6 hosts, 2-3 candidates each, one candidate breaks
at request 1000). Same traffic for every policy (common random numbers).
Regret per request = best expected reward among working candidates minus the
chosen one's, reward = p - usd / $0.10.

5,000 requests, seed 2026:

| Policy | Success | $ total | $ per success | Regret | Regret per request | Broken-arm hits |
|---|---|---|---|---|---|---|
| v0 | 96.2% | 52.43 | 0.01090 | 204.7 | 0.0409 | 1 |
| v1 | 94.4% | 25.59 | 0.00542 | 25.2 | 0.0050 | 1 |
| always-cheapest | 67.9% | 2.74 | 0.00081 | 1117.8 | 0.2236 | 1 |
| always-most-reliable | 97.0% | 93.81 | 0.01933 | 577.1 | 0.1154 | 1 |

Over seeds 1-4 the ordering holds: v1 regret 20-33, v0 123-326, cheapest
1028-1065, most-reliable 578-591. v0 buys about 1-2 points of success over v1 for
about twice the $ per success, because its 95% bar sends hard hosts to the dearest
route. These are synthetic numbers; they show the policies behave as designed, not
what live traffic will do.
