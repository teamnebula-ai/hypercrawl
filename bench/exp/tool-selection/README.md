# Tool-selection accuracy (Phase 7 P7.1)

A fixed set of 50 agent prompts (`prompts.json`), each with the call expected on the
default `verbs` surface and on the older `core` surface (`null` when `core` cannot
reach the capability: inspect, apply, schedules/webhooks/tracking, status/setup).

Scoring (`score.ts`) is by **routed legacy tool**: the model's call and the expected
call are both resolved with `routeToolCall`, so a verb call that reaches the same
handler counts even when it relies on a default action or an inferred kind.
`toolAccuracy` also records whether the tool name itself matched.

## Live measurement: BLOCKED (no API key on the build machine)

```sh
ANTHROPIC_API_KEY=<key> npx tsx bench/exp/tool-selection/score.ts --max-usd 1 \
  --surface core --surface verbs --out /tmp/tool-selection.json
```

The script refuses to run without `--max-usd` and `ANTHROPIC_API_KEY`, and stops
before a call would pass the budget. 100 calls (50 prompts x 2 surfaces) with a
~3k-token tool list are roughly 0.35M input tokens. Do not commit the output.

## Offline proxy: schema size

```sh
npx tsx bench/exp/tool-selection/schema-size.ts
```

Bytes are `JSON.stringify` of the Anthropic tool definitions built from tools/list;
tokens are bytes / 4 (rough). "Capabilities" = distinct legacy tools the surface reaches.

| default surface | tools | bytes | ~tokens | capabilities reached |
| --- | --- | --- | --- | --- |
| before: `core` at dbfc3a2 | 11 | 10038 | 2510 | 48 |
| after: `verbs` | 9 | 10615 | 2654 | 65 |

(`legacy`, every Phase 1 name: 66 tools, 35825 bytes. The two missing capabilities on
`verbs` are registry rename/delete, kept in the `admin` toolset.)
