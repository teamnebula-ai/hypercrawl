/**
 * Pacer: the injectable seam the behaviour layer (P7.4) fills in later with
 * human-like timing, pointer movement and keystroke typing. The runtime calls it
 * before every acting step and lets it take over typing and clicking. The default
 * does nothing, so the runtime types with fill() and clicks directly.
 */
import type { ScriptDriver } from "./driver.js";
import type { StepKind } from "./schema.js";

export interface PacerContext {
  stepId: string;
  kind: StepKind;
  irreversible: boolean;
  driver: ScriptDriver;
}

export interface Pacer {
  /** Called before every acting step (click, type, select, upload). May wait. */
  beforeAction(ctx: PacerContext): Promise<void>;
  /** Type `text` into `handle`. Return true if the pacer typed it, false to let the runtime fill(). */
  typeText(ctx: PacerContext & { handle: string; text: string; clear: boolean; submit: boolean }): Promise<boolean>;
  /** Click `handle`. Return true if the pacer clicked, false to let the runtime click(). */
  moveAndClick(ctx: PacerContext & { handle: string }): Promise<boolean>;
}

export const noopPacer: Pacer = {
  async beforeAction() {},
  async typeText() {
    return false;
  },
  async moveAndClick() {
    return false;
  },
};
