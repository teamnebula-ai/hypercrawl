import { describe, it, expect, vi } from "vitest";
import { createClaudeCliAgentModel } from "./model-claude-cli.js";
import type { AgentMessage } from "./types.js";

const msg = (text: string): AgentMessage[] => [
  { role: "user", content: [{ type: "text", text }] },
];

describe("createClaudeCliAgentModel", () => {
  it("parses a tool call from the CLI's raw reply", async () => {
    const transport = vi.fn().mockResolvedValue('{"tool":"finish","input":{"data":"done"}}');
    const model = createClaudeCliAgentModel({ transport });

    const turn = await model.step(msg("go"), []);

    expect(turn.stopReason).toBe("tool_use");
    expect(turn.toolCalls).toEqual([{ id: "cc-1", name: "finish", input: { data: "done" } }]);
  });

  it("scopes synthetic ids (cc-N) to this model instance, incrementing per call", async () => {
    const transport = vi.fn().mockResolvedValue('{"tool":"finish","input":{"data":"x"}}');
    const model = createClaudeCliAgentModel({ transport });

    await model.step(msg("go"), []);
    const second = await model.step(msg("go again"), []);

    expect(second.toolCalls[0]?.id).toBe("cc-2");
  });

  it("surfaces non-JSON replies as plain text rather than throwing", async () => {
    const transport = vi.fn().mockResolvedValue("I'm not sure what to do here.");
    const model = createClaudeCliAgentModel({ transport });

    const turn = await model.step(msg("go"), []);

    expect(turn.stopReason).toBe("end_turn");
    expect(turn.toolCalls).toEqual([]);
  });

  it("passes system text to the transport separately from prompt (native channel)", async () => {
    // Regression: folding system into the user prompt (as model-hermes.ts must,
    // for lack of any other channel) gets a real Claude CLI call refused as a
    // prompt injection. The default transport must use --system-prompt instead
    // of ever concatenating it into -p; this asserts the transport SEAM keeps
    // them as separate fields so that contract is checkable without spawning
    // the real binary.
    const transport = vi.fn().mockResolvedValue('{"tool":"finish","input":{}}');
    const model = createClaudeCliAgentModel({ transport });

    await model.step(msg("go"), []);

    const body = transport.mock.calls[0]?.[0];
    expect(body.system.length).toBeGreaterThan(0);
    expect(body.prompt).not.toContain(body.system);
  });
});

describe("createClaudeCliAgentModel default transport (real execFile)", () => {
  it("invokes the CLI with --system-prompt as a SEPARATE argv element, never folded into -p", async () => {
    // A stub "claude" executable that echoes its argv as JSON. This exercises
    // the REAL execFile path (not the injected fake) without needing network or
    // an actual Claude Code login: execFile(bin, args) requires bin itself to be
    // the executable, so the stub is written as a self-contained Node shebang
    // script and used directly as `bin`, rather than passed as an argument to a
    // separately-invoked node.
    const fs = await import("node:fs/promises");
    const os = await import("node:os");
    const path = await import("node:path");

    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "claude-cli-stub-"));
    const stub = path.join(dir, "claude");
    await fs.writeFile(
      stub,
      "#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify({argv: process.argv.slice(2)}));\n",
      { mode: 0o755 },
    );

    const real = createClaudeCliAgentModel({ bin: stub, model: "claude-sonnet-5" });
    const turn = await real.step(msg("hello"), []);
    // The stub doesn't return valid JSON-tool-call shape, so this lands as text;
    // the point is inspecting what was actually invoked, via the echoed argv.
    const echoed = JSON.parse(turn.text) as { argv: string[] };

    const sysIdx = echoed.argv.indexOf("--system-prompt");
    const pIdx = echoed.argv.indexOf("-p");
    expect(sysIdx).toBeGreaterThan(-1);
    expect(pIdx).toBe(0);
    // The prompt (argv[1]) must NOT contain the system text verbatim -- that
    // would mean it was folded in rather than passed via --system-prompt.
    const promptArg = echoed.argv[pIdx + 1] ?? "";
    const systemArg = echoed.argv[sysIdx + 1] ?? "";
    expect(systemArg.length).toBeGreaterThan(0);
    expect(promptArg).not.toContain(systemArg);

    await fs.rm(dir, { recursive: true, force: true });
  });
});
