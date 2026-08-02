# hypercrawl

Defer to this repo's own README / config for build, test, and run commands.

<!-- team-context-pointer:start -->
## Team Context (shared memory)

Cross-project context + memory live in **team-context** (`$CLAUDE_CONFIG_DIR`, normally
`~/TeamNebula/team-context` — private repo `teamnebula-ai/team-context`). This repo resolves to
project code **`tmn`**.

**On start, load:** `boundary/RULES.md` (guardrails) → `projects-context/tmn/CONTEXT.md` →
`memory/tmn/records.jsonl` (frontmatter index; pull full notes on demand via
`shared/scripts/memory-recall.sh`). Persist new decisions/notes to `memory/tmn/` and back them
up with **`/tmn-sync`**.

**Expected layout:** this repo lives at `~/TeamNebula/<tenant>/repos/<name>`; shared context at
`~/TeamNebula/team-context`. If team-context is missing (fresh machine / new teammate), run
**`/tmn-context`** to clone + wire it before working — never work without shared memory. Full
workspace setup: **`team-context/README.md`**.
<!-- team-context-pointer:end -->
