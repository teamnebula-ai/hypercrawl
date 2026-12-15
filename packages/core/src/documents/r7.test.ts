/**
 * Phase 4 R7: Excel dates as ISO, zip64, OCR flag, document fetches through the
 * page's proxy. (Office-in-worker, OCR and legacy formats have their own files.)
 */
import { createServer as createHttpServer, type Server } from "node:http";
import { connect as netConnect, type AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { setEgressResolver } from "../egress.js";
import { datesXlsx, documentFixtures, toZip64 } from "./__fixtures__/generate.js";
import { tokenRecall } from "./__fixtures__/score.js";
import { documentLimitsFromEnv, extractDocument } from "./extract.js";
import { fetchDocumentBytes, fetchDocumentHtml, withDocumentRouting, type DocumentFetcher } from "./fetch.js";
import { openZip } from "./zip.js";

const byName = (n: string) => documentFixtures().find((f) => f.name === n)!;

async function dateTable(cases: Parameters<typeof datesXlsx>[0], opts?: Parameters<typeof datesXlsx>[1]): Promise<Record<string, string>> {
  const { extraction } = await extractDocument(datesXlsx(cases, opts));
  return Object.fromEntries((extraction.tables[0] ?? []).map((r) => [r[0]!, r[1]!]));
}

describe("XLSX dates as ISO", () => {
  it("converts serial dates by the cell's number format; plain numbers stay numbers", async () => {
    const t = await dateTable([
      { label: "builtin date", v: 45366, fmt: 14 },
      { label: "custom date", v: 45366, fmt: "dd/mm/yyyy;@" },
      { label: "datetime", v: 45366.604166666664, fmt: "yyyy-mm-dd hh:mm" },
      { label: "builtin datetime", v: 45366.75, fmt: 22 },
      { label: "time", v: 0.5, fmt: "h:mm:ss AM/PM" },
      { label: "elapsed", v: 1.25, fmt: "[h]:mm" },
      { label: "money", v: 1234.5, fmt: '"$"#,##0.00' },
      { label: "red number", v: 7, fmt: "[Red]0.00" },
      { label: "general", v: 45366 },
      { label: "percent", v: 0.25, fmt: 10 },
      { label: "iso cell", iso: "2023-07-01T09:30:00" },
    ]);
    expect(t["builtin date"]).toBe("2024-03-15");
    expect(t["custom date"]).toBe("2024-03-15");
    expect(t["datetime"]).toBe("2024-03-15T14:30:00");
    expect(t["builtin datetime"]).toBe("2024-03-15T18:00:00");
    expect(t["time"]).toBe("12:00:00");
    expect(t["elapsed"]).toBe("30:00:00");
    expect(t["money"]).toBe("1234.5");
    expect(t["red number"]).toBe("7");
    expect(t["general"]).toBe("45366");
    expect(t["percent"]).toBe("0.25");
    expect(t["iso cell"]).toBe("2023-07-01T09:30:00");
  });

  it("handles the 1900 leap-year bug", async () => {
    const t = await dateTable([
      { label: "one", v: 1, fmt: 14 },
      { label: "feb28", v: 59, fmt: 14 },
      { label: "phantom", v: 60, fmt: 14 },
      { label: "mar1", v: 61, fmt: 14 },
      { label: "y2k", v: 36526, fmt: 14 },
    ]);
    expect(t).toMatchObject({ one: "1900-01-01", feb28: "1900-02-28", phantom: "1900-02-29", mar1: "1900-03-01", y2k: "2000-01-01" });
  });

  it("honours the 1904 date system", async () => {
    const t = await dateTable([
      { label: "epoch", v: 0, fmt: 14 },
      { label: "later", v: 43904, fmt: 14 },
      { label: "with time", v: 43904.25, fmt: "yyyy-mm-dd hh:mm:ss" },
    ], { date1904: true });
    expect(t).toMatchObject({ epoch: "1904-01-01", later: "2024-03-15", "with time": "2024-03-15T06:00:00" });
  });
});

describe("zip64", () => {
  it("reads a zip64 archive (sizes and offsets in the zip64 extra field)", () => {
    const zip = openZip(toZip64(byName("memo.docx").bytes));
    expect(zip.has("word/document.xml")).toBe(true);
    expect(zip.text("word/document.xml")).toContain("reference LIB-4410.");
  });

  it("extracts an OOXML document packed as zip64", async () => {
    const f = byName("inventory.xlsx");
    const { extraction } = await extractDocument(toZip64(f.bytes));
    expect(extraction.kind).toBe("xlsx");
    expect(tokenRecall(f.goldText, extraction.markdown)).toBeGreaterThanOrEqual(0.95);
  });
});

describe("OCR flag", () => {
  it("is off by default and read from env", () => {
    expect(documentLimitsFromEnv({}).ocr).toBe(false);
    const on = documentLimitsFromEnv({ HYPERCRAWL_DOC_OCR: "1", HYPERCRAWL_DOC_OCR_MAX_PAGES: "3", HYPERCRAWL_DOC_OCR_LANG: "deu", HYPERCRAWL_DOC_OCR_LANG_PATH: "/opt/tessdata" });
    expect(on).toMatchObject({ ocr: true, ocrMaxPages: 3, ocrLang: "deu", ocrLangPath: "/opt/tessdata" });
  });
});

describe("document fetches use the page's proxy", () => {
  it("withDocumentRouting hands the render's proxy to the document fetcher", async () => {
    const fetchBytes = vi.fn<DocumentFetcher>(async (url) => ({ url, status: 200, contentType: "application/pdf", bytes: byName("report.pdf").bytes }));
    const routed = withDocumentRouting(async (_u: string, _o?: { proxy?: string; timeoutMs?: number }) => "<html></html>", { fetchBytes, env: {} });
    await routed("https://example.com/r.pdf", { proxy: "http://user:pw@proxy.example:8000" });
    expect(fetchBytes.mock.calls[0]![1]).toMatchObject({ proxy: "http://user:pw@proxy.example:8000" });
  });

  describe("fetchDocumentBytes through a real HTTP proxy", () => {
    let origin: Server;
    let proxy: Server;
    let proxyUrl = "";
    const seen: string[] = [];
    const pdf = () => byName("report.pdf").bytes;

    beforeAll(async () => {
      origin = createHttpServer((req, res) => {
        res.writeHead(200, { "content-type": "application/pdf" });
        res.end(pdf());
      });
      await new Promise<void>((r) => origin.listen(0, "127.0.0.1", r));
      const originPort = (origin.address() as AddressInfo).port;
      // A forward proxy: CONNECT tunnels and absolute-form GETs both land on `origin`.
      proxy = createHttpServer((req, res) => {
        seen.push(`GET ${req.url}`);
        const up = netConnect(originPort, "127.0.0.1", () => {
          up.write(`GET ${new URL(req.url!).pathname} HTTP/1.1\r\nhost: x\r\nconnection: close\r\n\r\n`);
        });
        res.socket!.pipe(up);
        up.pipe(res.socket!);
      });
      proxy.on("connect", (req, socket) => {
        seen.push(`CONNECT ${req.url}`);
        const up = netConnect(originPort, "127.0.0.1", () => {
          socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          up.pipe(socket);
          socket.pipe(up);
        });
      });
      await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
      proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
      setEgressResolver(async (host) => (host === "docs.example" ? [{ address: "93.184.216.34", family: 4 }] : [{ address: "10.0.0.5", family: 4 }]));
    });
    afterAll(async () => {
      setEgressResolver(null);
      await new Promise((r) => proxy.close(r));
      await new Promise((r) => origin.close(r));
    });

    it("sends the request through the proxy and returns the bytes", async () => {
      const got = await fetchDocumentBytes("http://docs.example/files/r.pdf", { maxBytes: 10_000_000, timeoutMs: 5_000, proxy: proxyUrl });
      expect(seen.some((s) => s.includes("docs.example"))).toBe(true);
      expect(got.status).toBe(200);
      expect(Buffer.from(got.bytes).equals(pdf())).toBe(true);
    });

    it("still refuses a private target before anything reaches the proxy", async () => {
      const before = seen.length;
      await expect(fetchDocumentBytes("http://intranet.example/x.pdf", { maxBytes: 1000, timeoutMs: 2_000, proxy: proxyUrl })).rejects.toThrow();
      expect(seen.length).toBe(before);
    });

    it("fetchDocumentHtml extracts a proxied document", async () => {
      const html = await fetchDocumentHtml("http://docs.example/files/r.pdf", { env: {}, proxy: proxyUrl });
      expect(html).toContain("Northern Terraces");
    });
  });
});
