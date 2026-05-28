import { describe, it, expect } from "vitest";
import { RequestSchema, ResponseSchema, CookieSchema } from "./protocol.js";

describe("RequestSchema", () => {
  it("accepts ping and cookies.pull", () => {
    expect(RequestSchema.parse({ id: "1", type: "ping" }).type).toBe("ping");
    expect(RequestSchema.parse({ id: "2", type: "cookies.pull", domain: "x.com" }).type).toBe("cookies.pull");
  });
  it("rejects unknown types", () => {
    expect(() => RequestSchema.parse({ id: "1", type: "nope" })).toThrow();
  });
});

describe("ResponseSchema", () => {
  it("accepts ok and error shapes", () => {
    expect(ResponseSchema.parse({ id: "1", ok: true, result: {} }).ok).toBe(true);
    expect(ResponseSchema.parse({ id: "1", ok: false, error: "boom" }).ok).toBe(false);
  });
});

describe("CookieSchema", () => {
  it("accepts a minimal cookie", () => {
    expect(CookieSchema.parse({ name: "s", value: "v", domain: "x.com", path: "/" }).name).toBe("s");
  });
});
