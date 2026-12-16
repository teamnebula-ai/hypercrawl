import { describe, expect, it } from "vitest";
import { parseReply } from "./vision-transport-protocol.js";

describe("parseReply", () => {
  it("reads the one action when the model writes a sentence around it", () => {
    expect(parseReply('I\'ll click the button.{"action":"left_click","coordinate":[10,20]}')).toEqual({
      kind: "action",
      input: { action: "left_click", coordinate: [10, 20] },
    });
    expect(parseReply('Finished. {"done":true,"summary":"42 followers"}')).toEqual({
      kind: "done",
      summary: "42 followers",
    });
  });

  it("rejects prose around two usable replies instead of picking one", () => {
    expect(
      parseReply('First {"action":"left_click","coordinate":[1,2]} then {"action":"type","text":"x"}').kind,
    ).toBe("bad");
  });

  it("keeps the reason for replies with no usable JSON", () => {
    expect(parseReply("no idea")).toEqual({ kind: "bad", reason: "not valid JSON" });
    expect(parseReply('{"action":"explode"}')).toEqual({ kind: "bad", reason: 'unknown action "explode"' });
  });
});
