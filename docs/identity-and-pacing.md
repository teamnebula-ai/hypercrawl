# Identity, stealth and pacing

How HyperCrawl presents a browser to a site: one stable identity per account, a small set of
stealth settings, and human pacing on actions. Every setting named here, with its default, is
in [CONFIG.md](CONFIG.md).

## Identity bundle

An identity is everything a site can cross-check about who is on the other end: the device
(UA family, GPU, screen, viewport, pixel ratio, cores), locale, `navigator.languages`, the
`Accept-Language` header and the timezone (`packages/core/src/identity.ts`).

- **Stable per account.** A pooled account's identity is seeded from `tenant:platform:label`,
  the same key its sticky exit is pinned with, so the account shows the same device in every
  session on a given host OS. Earlier releases drew a new device for every browser context.
- **Matched to the exit.** Timezone, locale and `Accept-Language` follow the exit's location:
  the account's stored proxy geo, else the owner's home set with `HYPERCRAWL_PROXY_HOME_GEO`
  (`country[/region[/city]]`), else none, which means `en-US` and the host's own timezone (right
  for a direct, unproxied exit). The same value fills `{country}`, `{region}` and `{city}` in an
  account's sticky proxy template.
- **Consistent.** The header and the browser's language list come from one source, formatted
  the way Chrome formats them (`en-US,en;q=0.9`), and the viewport is a maximized window on the
  identity's screen.
- A session that names no account gets one fixed default identity: `en-US`, the host's
  timezone, the same for every unnamed session.

Every account path uses this identity: pool captures, pinned Instagram browsers, guided login
and site profiles.

## Stealth settings

| Setting | Default | Effect |
| --- | --- | --- |
| `HYPERCRAWL_STEALTH` | `1` | Inject stealth patches before page scripts run |
| `HYPERCRAWL_STEALTH_PATCHES` | `minimal` | `minimal`: native switches and context options only; `legacy`: the old full set of JS getter and wrapper patches, kept for comparison |
| `HYPERCRAWL_HEADLESS_MODE` | `new` | `new`, `auto` or `shell`; see [Headless mode](USAGE.md#headless-mode) |

Detector results, the previous defaults (before) against the current ones (after), from
fixture probes (macOS n=3, Linux n=3):

| Backend | Detector | Before | After |
| --- | --- | --- | --- |
| Playwright | BrowserScan | Robot | Normal |
| Playwright | Pixelscan bot flags | 12 | 2 |
| Playwright | sannysoft failures | 2 | 0 |
| Playwright | CreepJS headless / stealth | 67% / 60% | 0% / 0% |
| Puppeteer | Pixelscan bot flags | 7 | 2 |
| Puppeteer | BrowserScan | Robot | Normal |

The old JS patches caused most of the flags. A "CDP detected" flag remains; removing it needs
changes to how the driver talks to the browser, which are not done. These are detector scores,
not measured outcomes on real sites.

## Human pacing

Browser actions in sessions are paced like a person: curved mouse paths to a random point in
the target, varied typing, and a short think and read dwell before acting.
`HYPERCRAWL_HUMANIZE` picks the mode:

| Value | Behaviour |
| --- | --- |
| `auto` (default) | Decides per action (below): fast unless the situation calls for careful or safe |
| `off` / `fast` (or `0`) | No pacing. The exact unpaced code path |
| `light` / `careful` (or `1`) | Short pauses, fast varied typing, no typos; dwell capped at 250 ms |
| `full` / `safe` | Think times, read dwell and typing from published human measurements, with occasional typos corrected with Backspace (`HYPERCRAWL_HUMAN_TYPO_RATE`, default 0.01) |

An explicit `off`, `light` or `full` is a hard override: risk and friction do not change it.

### How `auto` decides

Checked in this order, per action:

1. **safe** when the host is in `HYPERCRAWL_HUMANIZE_FULL_HOSTS`; or friction was seen on that host
   this session (a challenge page, HTTP 429, a pacing refusal, or a post whose result could not be
   verified); or the page is account-bound and the host is in `HYPERCRAWL_HUMANIZE_SAFE_HOSTS`
   (default: the large social sites; `none` clears it). Friction escalation lasts for the session
   (with `HYPERCRAWL_HUMANIZE_ESCALATION=stepwise`, one incident gives careful; see below).
2. **careful** when the page is account-bound on any other host, or the action commits something
   (a submit/post/apply/send control, Enter, or an irreversible script step).
3. **fast** for everything else: anonymous navigation, reading, clicking, scrolling and typing.

The mode and reason come back on act step results as `pacing: {mode, reason}`.

`HYPERCRAWL_HUMANIZE_FULL_HOSTS` puts specific hosts on `full` whatever the default is (unless
it is `off`). Host suffixes, comma-separated:

    HYPERCRAWL_HUMANIZE=light
    HYPERCRAWL_HUMANIZE_FULL_HOSTS=reddit.com,x.com

What is paced: `hypercrawl_session` / `hypercrawl_act` browser pages, `apply` form filling,
the LinkedIn profile session and action scripts. The experimental ref steps
(`hypercrawl_act` `action: "step"`, opt-in with `HYPERCRAWL_SNAPSHOT=1`) are paced too: they go
through the same session driver, so the same rules, caps and friction apply. Read paths (`hypercrawl_read`,
`hypercrawl_data`, crawls) are never paced.

Measured cost, on a loopback fixture (n=60 actions per mode, Playwright and Puppeteer):

| | off | light | full |
| --- | --- | --- | --- |
| Success | 60/60 | 60/60 | 60/60 |
| Added per click, median / p95 | 0 | 275 / 482 ms | 2,086 / 3,347 ms |
| Added per typed entry, median | 0 | 2.06 s | 6.28 s |
| 50-step task, median of 5 | 5.4 s | 37.3 s | 160.0 s |
| Teleport clicks | 43/43 | 0/55 | 0/55 |
| Clicks within 1 px of centre | 1.00 | 0.02 | 0.02 |
| Zero-dwell actions | 44/48 | 0–2/60 | 0/60 |

Typing is most of light's cost (about 100 ms per character). Not measured yet: whether any
real site challenges or restricts an account for its behaviour under any profile; the
two-week account test is blocked until test accounts exist.

Measured under `auto` on the same fixture (n=80 mixed actions: 20 account-bound, 6 commits;
50-step task, 3 repeats; Playwright, Puppeteer similar):

| 50-step task | all off | auto, no friction | auto, friction at step 35 | all light | all full |
| --- | --- | --- | --- | --- | --- |
| Wall time | 3.6 s | 9.9 s | 42.1 s | 33.9 s | 153.9 s |

Automation tells (teleport and dead-centre clicks) appeared only in actions `auto` ran fast.
Friction in this bench was injected; detecting it is covered by unit tests only.

#### Friction escalation: sticky or stepwise

`HYPERCRAWL_HUMANIZE_ESCALATION` sets what friction does under `auto`. The default is
`sticky`: the first incident puts the host on safe for the rest of the session (rule 1
above). `stepwise` raises the host one level per incident instead: careful after the first,
safe from the second. It never goes below what the host and page already require
(`HYPERCRAWL_HUMANIZE_FULL_HOSTS`, account-bound pages, `HYPERCRAWL_HUMANIZE_SAFE_HOSTS`,
commits), and it does not step back down. The floor is per host. The default stays sticky
until the owner decides.

On the same fixture (50-step task, median of 3 repeats, Playwright; Puppeteer within 4%):

| 50-step task | no friction | one incident (step 35) | two incidents (steps 10, 35) |
| --- | --- | --- | --- |
| sticky | 11.2 s | 44.0 s | 110.0 s |
| stepwise | 10.9 s | 13.2 s | 58.1 s |

All-light was 32.0 s in the same run. Teleport and dead-centre clicks were the same in both
modes for every scenario, because both only ever run an action fast before the first incident.
Whether real sites tolerate careful pacing after one incident is not measured.

### Daily caps and quiet hours

Paced drivers that are bound to an account also enforce, in the owner's timezone:

| Setting | Default | Effect |
| --- | --- | --- |
| `HYPERCRAWL_ACTION_DAILY_CAP` | `200` | Clicks, typed entries, key presses, selects and uploads per account per local day; `0` disables |
| `HYPERCRAWL_QUIET_HOURS` | `23:00-07:00` | Local hours when actions, navigation, page scripts and downloads are refused; `off` disables |
| `HYPERCRAWL_OWNER_TIMEZONE` | host timezone | IANA timezone for the day boundary and quiet hours |

A refusal is a `pacing_refused` error with the reason (`daily_cap` or `quiet_hours`) and
`nextAllowedAt`. Reading the page, tabs and screenshots are never gated.

These limits apply **only to account-bound pacers**, so a generic long-running agent session
gets the timing but is never refused. In the MCP server today the account-bound session is the
tenant's LinkedIn profile session. Counts are kept in process memory and reset on restart.

Action scripts have their own per-script caps (`HYPERCRAWL_SCRIPT_DAILY_CAP`,
`HYPERCRAWL_SCRIPT_MIN_GAP_S`); see [Action scripts](actions.md#caps-and-gaps).
