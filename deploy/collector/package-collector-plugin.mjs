import { build } from "esbuild";
import { readFile, writeFile, rename, mkdtemp, rm, chmod, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

const here = dirname(fileURLToPath(import.meta.url));
const launcher = `#!/bin/zsh
set -eu
HC_SCRIPTS="\${0:A:h}"
HC_CONFIG="\${HYPERCRAWL_COLLECTOR_CONFIG:-\${HOME}/.config/hypercrawl/collector.json}"
if [[ -e "$HC_CONFIG" || -L "$HC_CONFIG" || -n "\${HYPERCRAWL_COLLECTOR_CONFIG+x}" ]]; then
  HC_NODE="\${HYPERCRAWL_NODE:-$(command -v node || true)}"
  if [[ -z "$HC_NODE" ]]; then
    for candidate in /opt/homebrew/bin/node /usr/local/bin/node; do
      if [[ -x "$candidate" ]]; then HC_NODE="$candidate"; break; fi
    done
  fi
  if [[ -z "$HC_NODE" ]]; then print -u2 "HyperCrawl Collector requires Node.js 22 or later"; exit 1; fi
  exec "$HC_NODE" "$HC_SCRIPTS/local-stdio.mjs"
fi
exec /usr/bin/python3 "$HC_SCRIPTS/remote-stdio.py"
`;

/** Build into the marketplace source, then use the host's normal install/update. */
export async function packageCollectorPlugin(plugin) {
  const manifest = join(plugin, ".mcp.json");
  const manifestMode = (await stat(manifest)).mode & 0o777;
  const config = JSON.parse(await readFile(manifest, "utf8"));
  const server = config.mcpServers?.hypercrawl;
  if (server?.command !== "/bin/zsh" || ![".", "${PLUGIN_ROOT}"].includes(server.cwd ?? ".")) {
    throw new Error("Expected the HyperCrawl zsh plugin; refusing unrelated configuration");
  }
  const stage = await mkdtemp(join(tmpdir(), "hypercrawl-package-"));
  try {
    await build({ absWorkingDir: resolve(here, "../.."), entryPoints: [join(here, "local-stdio.ts")], outfile: join(stage, "local-stdio.mjs"),
      bundle: true, platform: "node", format: "esm", target: "node22", logLevel: "silent",
      external: ["bufferutil", "utf-8-validate"],
      banner: { js: 'import { createRequire as __hcCreateRequire } from "node:module"; const require = __hcCreateRequire(import.meta.url);' },
    });
    const files = { "local-stdio.mjs": await readFile(join(stage, "local-stdio.mjs")),
      "remote-stdio.py": await readFile(join(here, "remote-stdio.py")), "run-hypercrawl.sh": Buffer.from(launcher) };
    const hashes = Object.fromEntries(Object.entries(files).map(([name, bytes]) => [name, createHash("sha256").update(bytes).digest("hex")]));
    files["collector-package.json"] = Buffer.from(JSON.stringify({ schemaVersion: 1, files: hashes }, null, 2) + "\n");
    for (const [name, bytes] of Object.entries(files)) {
      const target = join(plugin, "scripts", name);
      const temporary = `${target}.new`;
      await writeFile(temporary, bytes, { mode: name.endsWith(".sh") ? 0o755 : 0o644 });
      await chmod(temporary, name.endsWith(".sh") ? 0o755 : 0o644);
      await rename(temporary, target);
    }
    server.args = ["${PLUGIN_ROOT}/scripts/run-hypercrawl.sh"];
    server.cwd = "${PLUGIN_ROOT}";
    const temporary = `${manifest}.new`;
    await writeFile(temporary, JSON.stringify(config, null, 2) + "\n", { mode: manifestMode });
    await chmod(temporary, manifestMode);
    await rename(temporary, manifest);
    return { status: "packaged", plugin, files: hashes };
  } finally { await rm(stage, { recursive: true, force: true }); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 3) throw new Error("Usage: package-collector-plugin.mjs PLUGIN_DIRECTORY");
  console.log(JSON.stringify(await packageCollectorPlugin(resolve(process.argv[2]))));
}
