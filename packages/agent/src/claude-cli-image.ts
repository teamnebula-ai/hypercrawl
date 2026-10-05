/** Shared screenshot execution for the CLI computer-use and Set-of-Mark transports. */
import { execFile } from "node:child_process";
import { join } from "node:path";

export type ClaudeCliExec = (args: {
  prompt: string;
  system: string;
  imagePath: string | null;
}) => Promise<string>;

const MAX_BUFFER = 1024 * 1024;

export function createClaudeCliImageExec(bin: string, model: string, timeoutMs: number, label = "vision"): ClaudeCliExec {
  return ({ prompt, system, imagePath }) =>
    new Promise<string>((resolve, reject) => {
      const args = ["-p", prompt, "--model", model, "--system-prompt", system];
      // The image is read by the CLI's own Read tool. A bare "Read" allow is
      // NOT scoped by cwd — the model could read any host path an on-screen
      // injection names. The path-scoped rule makes the permission engine deny
      // reads outside the image's temp dir (verified live: outside read =>
      // DENIED, inside read => ok).
      if (imagePath) args.push("--allowed-tools", `Read(${join(imagePath, "..")}/**)`);
      execFile(
        bin,
        args,
        {
          timeout: timeoutMs,
          maxBuffer: MAX_BUFFER,
          cwd: imagePath ? join(imagePath, "..") : undefined,
        },
        (err, stdout, stderr) => {
          if (err) {
            const tail = (stderr || stdout || "").trim().slice(-400);
            reject(new Error(`claude CLI (${label}) failed: ${err.message}${tail ? ` (${tail})` : ""}`));
            return;
          }
          const out = stdout.trim();
          if (!out) {
            reject(new Error(`claude CLI (${label}) returned empty output`));
            return;
          }
          resolve(out);
        },
      );
    });
}
