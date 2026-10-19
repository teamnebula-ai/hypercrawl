import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerRunDataTools, type RunDataToolsDeps } from "./run-data-tools.js";
import { registerScheduleTools, type ScheduleToolsDeps } from "./schedule-tools.js";
import { registerWebhookTools, type WebhookToolsDeps } from "./webhook-tools.js";

export type { RunView } from "./run-data-tools.js";
export type { ScheduleView } from "./schedule-tools.js";
export type { WebhookEvent, WebhookView } from "./webhook-tools.js";
export interface RunToolsDeps extends RunDataToolsDeps, ScheduleToolsDeps, WebhookToolsDeps {}

export function registerRunTools(server: McpServer, deps: RunToolsDeps): void {
  registerRunDataTools(server, deps);
  registerScheduleTools(server, deps);
  registerWebhookTools(server, deps);
}
