import { describe, it, expect } from "vitest";
import { FingerprintEvasion, TlSfingerprintEvasion, CanvasEvasion, WebGLEvasion, BehavioralNoise } from "./fingerprint-evasion.js";

describe("FingerprintEvasion", () => {
  describe("constructor options", () => {
    it("accepts level option", () => {
      const evasion = new FingerprintEvasion({ level: "aggressive" });
      expect(evasion).toBeInstanceOf(FingerprintEvasion);
    });

    it("defaults to none when no options provided", () => {
      const evasion = new FingerprintEvasion();
      expect(evasion).toBeInstanceOf(FingerprintEvasion);
    });
  });

  describe("TLS fingerprint evasion", () => {
    it("returns recommended cipher suites", async () => {
      const tls = new TlSfingerprintEvasion();
      const suites = await tls.getCipherSuites();
      expect(Array.isArray(suites)).toBe(true);
      expect(suites.length).toBeGreaterThan(0);
      expect(suites[0]).toContain("TLS_AES");
    });

    it("detects TLS version leakage", () => {
      const tls = new TlSfingerprintEvasion();
      // Returns false for non-existent page (mocked)
      expect(tls.detectTlsVersionLeakage(null as any)).toBe(false);
    });
  });

  describe("Canvas evasion", () => {
    it("generates fake canvas properties", async () => {
      const canvas = new CanvasEvasion();
      const props = await canvas.generateFakeCanvasProps(null as any as any);
      
      expect(props).toHaveProperty("devicePixelRatio");
      expect(props).toHaveProperty("renderer");
      expect(typeof props.devicePixelRatio).toBe("number");
    });

    it("fakes device pixel ratio", () => {
      const canvas = new CanvasEvasion();
      const fakeRatio = canvas.fakeDevicePixelRatio();
      expect(fakeRatio).toBe(0.8);
    });

    it("generates fake canvas hash with offset", () => {
      const canvas = new CanvasEvasion();
      const targetHash = "abc123";
      const fakeHash = canvas.generateFakeCanvasHash(targetHash, 0x42);
      
      expect(typeof fakeHash).toBe("string");
    });
  });

  describe("WebGL evasion", () => {
    it("disables WebGL in a page", async () => {
      const webgl = new WebGLEvasion();
      
      // Mock page for testing
      const mockPage = {
        evaluate: (script: string) => {
          return Promise.resolve({ renderer: "fake" });
        },
      } as any;

      await expect(webgl.disableWebgl(mockPage)).resolves.not.toThrow();
    });
  });

  describe("Behavioral noise injection", () => {
    it("injects timing noise into page", async () => {
      const behavioralNoise = new BehavioralNoise();
      
      const mockPage = {
        evaluate: (script: string) => {
          return Promise.resolve({});
        },
      } as any;

      await expect(behavioralNoise.injectTimingNoise(mockPage, 10)).resolves.not.toThrow();
    });

    it("injects fake mouse activity", async () => {
      const behavioralNoise = new BehavioralNoise();
      
      const mockPage = {
        evaluate: (script: string) => {
          return Promise.resolve({});
        },
      } as any;

      await expect(behavioralNoise.injectFakeActivity(mockPage)).resolves.not.toThrow();
    });
  });
});
