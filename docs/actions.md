# Action scripts

Action scripts post, reply, comment, send a form or check a login in a browser session you
have opened, with no model in the loop. Each script declares its pages, steps, selectors and
fallback selectors, and a verifier that checks the result after it acts. The code is in
`packages/scripts`; the MCP entry point is `hypercrawl_act` `action: "script"`
(`hypercrawl_script_run` underneath).

Only automate accounts you own or are authorized to use, at human volumes. Automated posting
can break a platform's terms, and detection costs the account, not just the request.

## The library

| Script | Inputs | Site | Returns |
| --- | --- | --- | --- |
| `x.post` | `text` (max 280) | x.com (also twitter.com) | the new status permalink (`postUrl`) |
| `x.reply` | `statusUrl`, `text` (max 280) | x.com | the reply's permalink (`replyUrl`), checked to answer the parent |
| `reddit.comment` | `threadUrl`, `text` (max 10,000) | old.reddit.com | the comment permalink (`commentUrl`) |
| `reddit.post` | `subreddit`, `title` (max 300), `body` (max 40,000) | old.reddit.com, a community the account owns | the post permalink (`postUrl`) |
| `linkedin.post` | `text` (max 3,000) | www.linkedin.com; off by default (see LinkedIn below) | the activity permalink (`postUrl`) |
| `form.contact` | `name`, `email`, `topic`, `message` | generic: any site with a `/contact` form of that shape; pass its base `url` | the confirmation page URL (`resultUrl`) |
| `login.check` | none | generic: a web app with an account menu on `/home`; pass its base `url` | `login.state`: `logged_in`, `logged_out` or `unknown` |

`linkedin.post` is built from a hand-written fixture and has only been tested offline.

`hypercrawl_status` `action: "scripts"` lists this library and, per script, whether it is authored
on this server (with the authored version and host); `domain` filters by site.

For one-off steps without a script, the experimental ref steps (`hypercrawl_act`
`action: "observe"` and `action: "step"`, opt-in with `HYPERCRAWL_SNAPSHOT=1`; see
[USAGE](USAGE.md#snapshot-reads-and-ref-steps-experimental-opt-in)) drive a session one
element at a time. An irreversible step there needs `confirm: true`. Confirmed steps go
through the session driver's daily caps and quiet hours, which apply only when the session is
bound to an account key, as for the other browser steps. They have no verifier, receipts or idempotency keys.

## Running a script

Scripts run in a session from `hypercrawl_session` `action: "open"` that is signed in to the
site. The flow is author once, preview, then commit:

```jsonc
// 1. Open a signed-in session (a stored login for the domain, or storageState)
hypercrawl_session { "action": "open", "url": "https://x.com/home", "authDomain": "x.com" }

// 2. Author: visit the script's pages and store their structure fingerprints.
//    Navigation only; nothing is clicked or typed. Generic scripts need url.
hypercrawl_act { "action": "script", "sessionId": "<id>", "scriptId": "x.post", "author": true }
hypercrawl_act { "action": "script", "sessionId": "<id>", "scriptId": "form.contact", "author": true,
                 "url": "https://example.com" }

// 3. Dry run (the default): every step up to the irreversible one runs, the irreversible
//    step's target is found but not clicked, and the run stops there.
hypercrawl_act { "action": "script", "sessionId": "<id>", "scriptId": "x.post",
                 "inputs": { "text": "Hello" } }

// 4. Commit: confirm:true needs an idempotencyKey (any unique string; reuse it on retry).
hypercrawl_act { "action": "script", "sessionId": "<id>", "scriptId": "x.post",
                 "inputs": { "text": "Hello" }, "confirm": true, "idempotencyKey": "post-2026-12-13-1" }
```

Authored scripts are kept in process memory per tenant, so author again after a server
restart. A script that is not authored yet answers "not authored on this server yet: call
again with author:true".

A script id can be authored on several sites (for example `form.contact`); each site keeps its
own version line. A run uses the line for `url` when given, else for the page the session is on
(the site's host, an alias or a subdomain of either). When the id is authored on several sites
and the page is on none of them (for example `about:blank`), the run is refused with
`SCRIPT_HOST_AMBIGUOUS`, which lists the hosts: pass `url` or navigate to the site first.

The result is JSON with a `status`:

| `status` | Meaning |
| --- | --- |
| `dry_run` | Preview only; `stoppedBefore` names the irreversible step, `pending` the steps not run |
| `succeeded` | Done and verified; `resultUrl` is the permalink, `verified: true` |
| `duplicate` | Already done: `previous` is the earlier receipt, or the effect was found on the page |
| `failed` | `failure.kind` says why (for example `policy_blocked`, `input_invalid`, `selector_missing`, `unexpected_page`, `timeout`, `postcondition_failed`) and `irreversiblePerformed` whether the action may have happened |
| `needs_reauthoring` | The site changed too much; nothing irreversible ran and the script is flagged |

Every result also has `receipts`: `"store"` when receipts are durable, `"process_memory"`
when they are not (see below).

## Duplicates, idempotency keys and receipts

Two layers stop a repeat:

1. **The verb key.** On `hypercrawl_act`, a call with an `idempotencyKey` runs once per tenant
   and key; a repeat returns the first result, and the same key with different arguments is
   refused. This record is in process memory (24 hours).
2. **The script receipt.** Each script derives its own key from its inputs (for example
   `x.post` from `text`, `x.reply` from `statusUrl` and `text`, `reddit.post` from `subreddit`
   and `title`, `form.contact` from `email` and `message`), plus the tenant, the script id and
   the script's site host, so the same inputs on two sites are two submissions. The runtime claims that key just
   before the irreversible step and never releases it once the step may have run, so a crash
   leaves a pending receipt that blocks a repeat instead of risking a second post. A repeat
   under a new verb key still returns `duplicate`. Several scripts also look for the same
   text already on the page before acting.

Receipts are durable only with a database: when `DATABASE_URL` (or `APP_DATABASE_URL`) is set,
they live in Postgres (`hypercrawl.script_action_receipts`) and survive restarts and replicas.
Without one they are in process memory and a restart forgets them. In the offline benchmark
without a database, `reddit.post` and `form.contact` reposted on replay (40/40); with Postgres
configured, receipts deduplicated. **Set `DATABASE_URL` before using scripts on a real
account.**

## Caps and gaps

Before the irreversible step of a confirm run, the server checks two limits per tenant and
script. A refusal stops the run with `policy_blocked`, and nothing is claimed or performed.

| Setting | Default | Effect |
| --- | --- | --- |
| `HYPERCRAWL_SCRIPT_DAILY_CAP` | `20` | Irreversible actions per tenant and script in any rolling 24 hours; `0` = no cap |
| `HYPERCRAWL_SCRIPT_MIN_GAP_S` | `60` | Minimum seconds between two irreversible actions of one tenant and script; `0` = no gap |

With a database the limits count from the receipts table, so restarts and replicas share them.

A failed run keeps its slot once an irreversible step may have run: a press that threw, a run
that failed after the press (including a later press refused after an earlier one ran), or a
result that did not verify. Its receipt stays too, so a retry with the same inputs returns
`duplicate` and never posts twice. A run that failed before anything irreversible was pressed
(a pacing refusal, or a target that would not take the press) frees both the receipt and the slot.
Steps inside a run are also paced like a person, which has its own caps; see
[Identity, stealth and pacing](identity-and-pacing.md).

## When a site changes

Each authored page carries a structure fingerprint. When a step lands on that page, the live
structure is compared first:

- **reuse**: the page matches; only the primary selectors are used.
- **heal**: a minor change; the script tries its fallback selectors, then re-verifies. A healed
  success is flagged so the fingerprint and selectors can be refreshed.
- **regenerate**: a major change; the run stops with `needs_reauthoring` before acting and
  never guesses. Author the script again (or update it) before the next run.

## LinkedIn

Acting on LinkedIn is off. `linkedin.post` (and any script on a LinkedIn host) is refused
unless both hold:

1. the owner sets `HYPERCRAWL_LINKEDIN_ACT=1`; and
2. the session is the tenant's LinkedIn server profile (`hypercrawl_session` `action: "open"`
   on a linkedin.com URL, which needs `HYPERCRAWL_LINKEDIN_PROFILE_DIR`; see
   [LinkedIn through your own browser](linkedin-current-profile.md)). Saved cookies or a
   separate browser session are refused.

The agent and `apply` still refuse LinkedIn either way.

## Measured results

Offline, against loopback fixtures (n=20 per row). **No live run yet**: it is blocked until
test accounts exist, so these numbers say the scripts and their guards work on fixtures, not
that they succeed on the live sites.

| Check | Result |
| --- | --- |
| `x.post`, `x.reply`, `linkedin.post` (fixture), `reddit.comment`, `reddit.post`, `form.contact` | 20/20 each, with a verified permalink |
| Minor redesign | healed 20/20 |
| Major redesign | `needs_reauthoring` 20/20 |
| Replay with the same key | `duplicate` 40/40, 0 duplicate receipts |
| `login.check` | `logged_in` 20/20 and `logged_out` 20/20 |

`hypercrawl_apply` called directly (with `HYPERCRAWL_TOOLSETS=agent`, `legacy` or `all`) and the
CLI's REST `POST /apply` accept `confirm:true` without an idempotency key (through `hypercrawl_act`
the key is required). Without one they derive the key from the application (url, profile, context,
session), and both share one guard: a confirmed application runs once per tenant and key, a repeat
returns the first result, and a repeat after a failure is refused as in doubt (REST: 409
`IN_DOUBT`; a key reused for a different application: 409 `IDEMPOTENCY_KEY_REUSED`). A refusal
before anything was submitted (the daily spend quota, no free browser context) is not a failure
in doubt: retry once the quota frees. The record is
in-process (24 hours) and does not survive a restart.
