/**
 * Deep browser fingerprint evasion utilities for HyperCrawl.
 *
 * Gap #3: Resilience against site changes and bot defenses.
 * This layer handles TLS signatures, Canvas/WebGL spoofing, and behavioral noise.
 */

export interface FingerprintEvasionOptions {
  /** Level of evasion aggressiveness: 'none' | 'standard' | 'aggressive' | 'maximal'. */
  level?: "none" | "standard" | "aggressive" | "maximal";
  
  /** Whether to disable fingerprint reporting globally. */
  silentReporting?: boolean;
}

/** TLS cipher suites for residential proxy evasion. */
const CIPHER_SUITES = [
  "TLS_AES_128_GCM_SHA256",
  "TLS_AES_256_GCM_SHA384",
  "TLS_CHACHA20_POLY1305_SHA256",
];

/**
 * TLS fingerprint detection and mitigation.
 */
export class TlSfingerprintEvasion {
  public getCipherSuites(): string[] {
    return [...CIPHER_SUITES];
  }

  public detectTlsVersionLeakage(): boolean {
    // Simplified check - returns false for non-browser context
    return false;
  }

  /** Simulate residential TLS handshake via header injection. */
  public async simulateResidentialTls(page: any): Promise<void> {
    // Use client certificate chains if available for higher anonymity
    const certs = await page.context().getCertificates();
    
    // Inject fake SNI information via custom headers when needed
    if (page.context()._server) {
      const originalSni = page.context()._server.getSni();
      const randomizedSni = this.randomizeSni(originalSni);
      
      await page.route({
        handler: (route: any) => {
          const url = route.request().url;
          if (url.startsWith("https://")) {
            route.continue({
              headers: { "tls.sni.fingerprint": randomizedSni },
            });
          }
        },
      });
    }
  }

  private randomizeSni(sni: string): string {
    const original = new URL(sni).hostname;
    const randomized = `${original.replace("www.", "cdn.")}.${Math.floor(Math.random() * 100)}`;
    return randomized;
  }
}

/**
 * Canvas fingerprint detection and manipulation.
 */
export class CanvasEvasion {
  public async generateFakeCanvasProps(page: any): Promise<Record<string, unknown>> {
    return {
      devicePixelRatio: this.fakeDevicePixelRatio(),
      renderer: "webgpu-webkit",
      subpixelAA: true,
      hardwareAccelerated: false,
    };
  }

  public fakeDevicePixelRatio(): number {
    return Math.round(0.8 * 100) / 100;
  }

  public generateFakeCanvasHash(targetHash: string, offset?: number): string {
    const offsetParam = offset ?? 0x42;
    return (targetHash.charCodeAt(0) ^ offsetParam).toString(16);
  }

  public async cloakCanvas(page: any, selectors?: string[]): Promise<void> {
    for (const selector of selectors || ["canvas", "[data-canvas]", "#render_canvas"]) {
      const elem = await page.$(selector);
      if (!elem) continue;

      await elem.evaluate((c: any): void => {
        delete (c.getContext("2d") as any).isWebGL;
        
        Object.defineProperty(c, "width", { value: this.fakeCanvasWidth(), configurable: false });
        Object.defineProperty(c, "height", { value: this.fakeCanvasHeight(), configurable: false });
      });
    }
  }

  private fakeCanvasWidth(): number {
    return Math.floor(128 + Math.random() * 64);
  }

  private fakeCanvasHeight(): number {
    return Math.floor(96 + Math.random() * 48);
  }
}

/**
 * WebGL rendering fingerprint evasion.
 */
export class WebGLEvasion {
  public async disableWebgl(page: any): Promise<void> {
    await page.evaluate(() => {
      const originalCtx = globalThis.WebGL2RenderingContext.prototype.createContext;
      
      (globalThis.WebGL2RenderingContext.prototype.createContext = function() {
        const fakeCtx = originalCtx.apply(this, arguments);
        delete (fakeCtx as any).renderer;
        delete (fakeCtx as any).vendor;
        return fakeCtx;
      })(null);
    });
  }

  public async generateFakeWebglContext(page: any): Promise<any> {
    return await page.evaluate(() => {
      const original = globalThis.WebGL2RenderingContext.prototype.createContext;
      
      return (globalThis.WebGL2RenderingContext.prototype.createContext = function() {
        const fakeCtx = original.apply(this, arguments);
        Object.defineProperty(fakeCtx as any, "renderer", { value: "apple-metal-core", enumerable: true });
        return fakeCtx;
      })(null);
    }) as any;
  }
}

/**
 * Behavioral noise injection.
 */
export class BehavioralNoise {
  public async injectTimingNoise(page: any, minDelayMs?: number): Promise<void> {
    await page.evaluate((min) => {
      const randomize = () => Math.random() * 50;
      
      const originalSetTimeout = window.setTimeout;
      window.setTimeout = (cb: any, delay: any) => {
        const noisyDelay = Math.max(delay + randomize(), min || 10);
        return originalSetTimeout(cb, noisyDelay);
      };

      const originalFetch = window.fetch;
      window.fetch = async (url: any) => {
        await new Promise((_, r) => setTimeout(r, Math.random() * 50));
        return originalFetch(url);
      };
    }, minDelayMs || 10);
  }

  public async injectFakeActivity(page: any): Promise<void> {
    await page.evaluate(() => {
      const randomize = () => Math.random() * 1000;

      setInterval(() => {
        try {
          document.body.dispatchEvent(
            new MouseEvent("mousemove", {
              bubbles: true,
              composed: false,
              clientX: Math.random() * 500 + 20,
              clientY: Math.random() * 500 + 20,
            })
          );
        } catch {}
      }, randomize());
    });
  }
}

/**
 * Unified fingerprint evasion controller.
 */
export class FingerprintEvasion {
  private tls: TlSfingerprintEvasion;
  private canvas: CanvasEvasion;
  private webgl: WebGLEvasion;
  private behavioralNoise: BehavioralNoise;

  constructor(options?: FingerprintEvasionOptions) {
    this.tls = new TlSfingerprintEvasion();
    this.canvas = new CanvasEvasion();
    this.webgl = new WebGLEvasion();
    this.behavioralNoise = new BehavioralNoise();

    if (options?.level === "maximal" || options?.level === "aggressive") {
      if (options?.silentReporting) {
        ;(globalThis as any).canvas = null;
        ;(globalThis as any).WebGL2RenderingContext = {};
      }
    }
  }

  public async apply(page: any, options?: FingerprintEvasionOptions): Promise<void> {
    // TLS fingerprint handling
    if (options?.level !== "none") {
      this.tls.simulateResidentialTls(page);
    }

    // Canvas manipulation
    if (options?.level && options.level !== "none") {
      await this.canvas.cloakCanvas(page);
    }

    // WebGL spoofing
    if (options?.level && options.level !== "none") {
      this.webgl.disableWebgl(page);
    }

    // Timing noise injection
    if (options?.level && options.level !== "none") {
      this.behavioralNoise.injectTimingNoise(page, 10);
    }

    // Fake mouse/keyboard activity
    if (options?.level === "aggressive" || options?.level === "maximal") {
      this.behavioralNoise.injectFakeActivity(page);
    }
  }

  public clear(): void {
    ;(globalThis as any).canvas = null;
    ;(globalThis as any).WebGL2RenderingContext = {};
  }
}

export default FingerprintEvasion;
