import { describe, it, expect } from "vitest";
import { PACKAGE_NAME } from "./index.js";

describe("toolchain smoke", () => {
  it("imports a workspace module", () => {
    expect(PACKAGE_NAME).toBe("@hypercrawl/shared");
  });
});
