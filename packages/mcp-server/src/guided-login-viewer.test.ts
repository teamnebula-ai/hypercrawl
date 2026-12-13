import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright";
import { serverBrowserArgs } from "@hypercrawl/core";
import { expect, it } from "vitest";
import { viewerHtml } from "./guided-login.js";

async function fixture(stateStatus: number, inputStatus: number) {
  const calls = { frames: 0, inputs: 0 };
  const server = createServer((req, res) => {
    if (req.url?.startsWith("/login/frame")) {
      calls.frames++;
      res.writeHead(200, { "Content-Type": "image/svg+xml" });
      res.end('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>');
    } else if (req.url === "/login/state") {
      res.writeHead(stateStatus, { "Content-Type": "application/json" });
      res.end(JSON.stringify(stateStatus === 200 ? { state: "waiting" } : { error: "unavailable" }));
    } else if (req.url === "/login/input") {
      calls.inputs++;
      // Do not read, persist, or echo the input body.
      req.resume();
      res.writeHead(inputStatus, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "unavailable" }));
    } else {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(viewerHtml("instagram"));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address !== "object") throw new Error("Fixture did not listen");
  const browser = await chromium.launch({ args: serverBrowserArgs(process.env) }).catch(async (error) => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw error;
  });
  try {
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${address.port}/login`);
    return {
      page, calls,
      close: async () => {
        await browser.close();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      },
    };
  } catch (error) {
    await browser.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw error;
  }
}

it("stops the viewer when its first-party session expires instead of leaving a stale 2FA screen", async () => {
  const f = await fixture(404, 200);
  try {
    await f.page.locator("#bar").waitFor({ state: "detached" });
    expect(await f.page.locator("#s").innerText()).toContain("has expired");
    expect(await f.page.locator("#v").count()).toBe(0);
    const before = f.calls.frames;
    await delay(800);
    // A frame already in flight may finish; periodic polling must stop.
    expect(f.calls.frames - before).toBeLessThanOrEqual(1);
    expect(f.calls.inputs).toBe(0);
  } finally { await f.close(); }
}, 15000);

it("does not replay failed input and removes unusable controls on a terminal response", async () => {
  const f = await fixture(200, 410);
  try {
    await f.page.locator("#t").fill("synthetic input");
    await f.page.locator("#send").click();
    await f.page.locator("#bar").waitFor({ state: "detached" });
    expect(await f.page.locator("#s").innerText()).toContain("has expired");
    await delay(800);
    expect(f.calls.inputs).toBe(1);
  } finally { await f.close(); }
}, 15000);

it("reports uncertain input once without claiming that it will retry", async () => {
  const f = await fixture(200, 502);
  try {
    await f.page.locator("#t").fill("synthetic input");
    // One gesture queues typing and Enter; a failed type must stop that Enter.
    await f.page.locator('[data-k="Enter"]').click();
    await f.page.waitForFunction("document.getElementById('s')?.textContent?.includes('not confirmed')");
    expect(await f.page.locator("#t").inputValue()).toBe("");
    await delay(800);
    expect(f.calls.inputs).toBe(1);
    expect(await f.page.locator("#bar").count()).toBe(1);
  } finally { await f.close(); }
}, 15000);

it("forwards text and the submit key when the user presses Enter in the text box", async () => {
  const f = await fixture(200, 200);
  try {
    const inputs: string[] = [];
    f.page.on("request", (request) => {
      if (new URL(request.url()).pathname !== "/login/input") return;
      const { type, key } = request.postDataJSON();
      inputs.push(key ? `${type}:${key}` : type);
    });
    await f.page.locator("#t").fill("synthetic input");
    await f.page.locator("#t").press("Enter");
    await expect.poll(() => inputs, { timeout: 2000 }).toEqual(["type", "key:Enter"]);
  } finally { await f.close(); }
}, 15000);
