import { afterEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { fetchPublicText, isPublicAddress } from "./public-fetch.js";
import { extractLinks, htmlToMarkdown } from "@hypercrawl/core";
import { documentFixtures } from "../../core/src/documents/__fixtures__/generate.js";

const transport = vi.hoisted(() => ({ pages: [] as Array<{ status?: number; body: string | Buffer; location?: string; type?: string; hang?: boolean }>, urls: [] as string[], accepts: [] as string[], address: "8.8.8.8" }));
vi.mock("node:dns/promises", () => ({ lookup: async () => [{ address: transport.address, family: 4 }] }));
vi.mock("node:https", () => ({ get: (url: URL, options: Record<string, any>, callback: (response: any) => void) => {
  transport.urls.push(url.href);
  transport.accepts.push(String(options.headers.Accept ?? ""));
  expect(options.headers.Authorization).toBeUndefined();
  expect(options.headers.Cookie).toBeUndefined();
  expect(options.autoSelectFamily).toBe(false);
  const req = new EventEmitter() as any;
  req.destroy = (error: Error) => req.emit("error", error);
  queueMicrotask(() => options.lookup(url.hostname, {}, (error: Error | null, address: string) => {
    if (error) { req.emit("error", error); return; }
    expect(address).toBe("8.8.8.8");
    const fixture = transport.pages.shift()!;
    if (fixture.hang) {
      options.signal.addEventListener("abort", () => req.emit("error", new Error("request aborted")), { once: true });
      return;
    }
    const response = new PassThrough() as any;
    response.statusCode = fixture.status ?? 200;
    response.headers = { "content-type": fixture.type ?? "text/html; charset=utf-8", ...(fixture.location ? { location: fixture.location } : {}) };
    callback(response);
    response.end(fixture.body);
  }));
  return req;
} }));
afterEach(() => { transport.pages = []; transport.urls = []; transport.accepts = []; transport.address = "8.8.8.8"; });

describe("anonymous public HTTP", () => {
  it.each(["8.8.8.8", "1.1.1.1", "2001:4860:4860::8888"])("allows public address %s", (address) => {
    expect(isPublicAddress(address)).toBe(true);
  });
  it.each(["127.0.0.1", "10.1.2.3", "169.254.169.254", "100.64.0.1", "192.168.1.1", "172.16.0.1", "192.0.2.1", "198.18.0.1", "224.0.0.1", "::1", "fc00::1", "fe80::1", "::ffff:127.0.0.1", "2001:db8::1", "2002:7f00:1::", "not-an-ip"])("rejects nonpublic address %s", (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });
  it("reads a successful response through the validated DNS result", async () => {
    transport.pages = [{ body: "<main>Public company facts</main>" }];
    expect(await fetchPublicText("https://company.test/")).toBe("<main>Public company facts</main>");
  });
  it("normalizes Markdown responses without losing company facts or discovery links", async () => {
    transport.pages = [{ type: "text/markdown; charset=utf-8", body: "# Company\n\nOur team has 1,200 employees.\n\n[About us](/about)" }];
    const html = await fetchPublicText("https://company.test/");
    expect(htmlToMarkdown(html)).toContain("1,200 employees");
    expect(extractLinks(html, "https://company.test/", { sameOrigin: true })).toEqual(["https://company.test/about"]);
  });
  it("aborts an in-flight public request when its search slice ends", async () => {
    transport.pages = [{ body: "", hang: true }];
    const controller = new AbortController();
    const pending = fetchPublicText("https://company.test/", { signal: controller.signal });
    const rejected = expect(pending).rejects.toThrow("request aborted");
    await new Promise(resolve => setImmediate(resolve));
    controller.abort();
    await rejected;
  });
  it("rejects a private DNS answer before any body is read", async () => {
    transport.address = "127.0.0.1";
    await expect(fetchPublicText("https://company.test/")).rejects.toThrow("public");
  });
  it("does not follow redirects to another company or metadata service", async () => {
    transport.pages = [{ status: 302, body: "", location: "http://169.254.169.254/latest/meta-data/" }];
    await expect(fetchPublicText("https://company.test/")).rejects.toThrow("redirect");
    expect(transport.urls).toEqual(["https://company.test/"]);
  });
  it("follows same-company redirects without forwarding credentials", async () => {
    transport.pages = [{ status: 301, body: "", location: "https://www.company.test/about" }, { body: "<main>About us</main>" }];
    expect(await fetchPublicText("https://company.test/")).toBe("<main>About us</main>");
    expect(transport.urls).toEqual(["https://company.test/", "https://www.company.test/about"]);
  });
  it("treats a missing metadata document as empty instead of rendering its error page", async () => {
    transport.pages = [{ status: 404, body: "<h1>Not found</h1>" }];
    expect(await fetchPublicText("https://company.test/sitemap.xml")).toBe("");
  });
  it.each(["not a URL", "file:///etc/passwd", "http://127.0.0.1/", "https://user:secret@company.test/", "https://company.test:8443/"])("rejects unsafe URL %s", async (url) => {
    await expect(fetchPublicText(url)).rejects.toThrow("public");
    expect(transport.urls).toEqual([]);
  });
  it("rejects oversized responses", async () => {
    transport.pages = [{ body: "x".repeat(2 * 1024 * 1024 + 1) }];
    await expect(fetchPublicText("https://company.test/")).rejects.toThrow("size");
  });
  it("bounds a same-company redirect loop", async () => {
    transport.pages = Array.from({ length: 5 }, () => ({ status: 302, location: "/", body: "" }));
    await expect(fetchPublicText("https://company.test/")).rejects.toThrow("redirect limit");
    expect(transport.urls).toHaveLength(5);
  });

  describe("documents (Phase 4 R7)", () => {
    const fixture = (n: string) => documentFixtures().find((f) => f.name === n)!.bytes;
    it("returns a PDF as a document whose markdown carries its text and tables", async () => {
      transport.pages = [{ body: fixture("report.pdf"), type: "application/pdf" }];
      const out = await fetchPublicText("https://company.test/files/annual-report.pdf");
      expect(htmlToMarkdown(out)).toContain("| Northern Terraces | 14 | 312.5 |");
      expect(transport.accepts[0]).toMatch(/application\/pdf/);
    });
    it("sniffs an Office document served as octet-stream", async () => {
      transport.pages = [{ body: fixture("memo.docx"), type: "application/octet-stream" }];
      expect(htmlToMarkdown(await fetchPublicText("https://company.test/download?id=3"))).toContain("LIB-4410");
    });
    it("reads a legacy .doc", async () => {
      transport.pages = [{ body: fixture("library-hours.doc"), type: "application/msword" }];
      expect(htmlToMarkdown(await fetchPublicText("https://company.test/hours.doc"))).toContain("code LIB-204");
    });
    it("still refuses other binary types, and a document type whose bytes are not a document", async () => {
      transport.pages = [{ body: Buffer.from([137, 80, 78, 71]), type: "image/png" }];
      await expect(fetchPublicText("https://company.test/logo.png")).rejects.toThrow("readable");
      transport.pages = [{ body: "<html>error</html>", type: "application/pdf" }];
      await expect(fetchPublicText("https://company.test/missing.pdf")).rejects.toThrow(/readable|document/);
    });
  });
});
