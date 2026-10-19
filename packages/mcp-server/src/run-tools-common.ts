export interface ScopedToolDeps {
  tenantId: string | (() => string);
  onError?: (error: unknown, tool: string) => void | Promise<void>;
}
export const ok = (payload: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
});
export const err = (text: string) => ({
  isError: true as const, content: [{ type: "text" as const, text }],
});
type ToolReply = ReturnType<typeof ok> | ReturnType<typeof err>;

/** Resolve scope for each call; database errors remain internal. */
export async function scopedTool(
  deps: ScopedToolDeps, tool: string, operation: (tenantId: string) => Promise<ToolReply>,
): Promise<ToolReply> {
  try {
    const tenant = typeof deps.tenantId === "function" ? deps.tenantId() : deps.tenantId;
    if (typeof tenant !== "string" || tenant.trim().length === 0) throw new Error("Missing run-tool tenant");
    return await operation(tenant);
  } catch (error) {
    const log = () => console.error(`[run-tools] ${tool} failed`);
    try {
      if (deps.onError) void Promise.resolve(deps.onError(error, tool)).catch(log);
      else log();
    } catch { log(); }
    return err(`${tool} failed`);
  }
}
