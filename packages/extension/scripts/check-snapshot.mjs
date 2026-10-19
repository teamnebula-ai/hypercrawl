// Offline DOM regression. Uses a fresh test browser, never a user profile.
import assert from "node:assert/strict";
import puppeteer from "puppeteer";
import { snapshotLinkedInPage } from "../src/linkedin-reader.js";

const browser = await puppeteer.launch({ headless: true });
try {
  const page = await browser.newPage();
  const navigation = '<nav id="global-nav"><a href="https://www.linkedin.com/feed/">Feed</a><a href="https://www.linkedin.com/mynetwork/">Network</a></nav>';
  await page.setContent(`<title>Profile</title>${navigation}<main>
    <h1>Example Person</h1><p>Readable headline</p>
    <script type="application/json">secret-script-token</script>
    <form><input value="secret-input"><textarea>secret-textarea</textarea></form>
    <div style="display:none">secret-hidden</div><div contenteditable>secret-draft</div>
    <div role="dialog">secret-conversation</div>
    <a data-token="secret-data" onclick="secret-code" href="https://www.linkedin.com/in/example/?token=secret-query">Profile link</a>
  </main><aside>secret-outside-main</aside>`);
  const result = await page.evaluate(snapshotLinkedInPage);
  assert.equal(result.authenticated, true);
  assert.equal(result.source, "chrome-profile");
  assert(result.text.includes("Readable headline"));
  assert(!JSON.stringify(result).includes("secret-"));
  assert(result.html.includes('href="https://www.linkedin.com/in/example/"'));

  const currentNavigation = '<header role="banner"><nav><button>Home</button><a href="https://www.linkedin.com/mynetwork">My Network</a><a href="https://www.linkedin.com/messaging/">Messaging</a><a href="https://www.linkedin.com/notifications/">Notifications</a><button>Me</button></nav></header>';
  await page.setContent(`${currentNavigation}<main><h1>Example Person</h1><p>Current layout</p></main>`);
  assert.equal((await page.evaluate(snapshotLinkedInPage)).authenticated, true);
  await page.setContent(`<div style="display:none">${currentNavigation}</div><main>Hidden navigation</main>`);
  assert.equal((await page.evaluate(snapshotLinkedInPage)).authenticated, false);
  await page.setContent(`${currentNavigation.replaceAll('https://www.linkedin.com', 'https://example.test')}<main>Unrelated links</main>`);
  assert.equal((await page.evaluate(snapshotLinkedInPage)).authenticated, false);
  await page.setContent(`${currentNavigation.replace('/mynetwork', '/mynetwork-other')}<main>Similar path</main>`);
  assert.equal((await page.evaluate(snapshotLinkedInPage)).authenticated, false);

  await page.setContent(`${navigation}<aside>secret-no-main</aside>`);
  assert.deepEqual(await page.evaluate(snapshotLinkedInPage), { url: "about:blank", authenticated: false, authRequired: false });

  await page.setContent('<main><input type="password"></main>');
  assert.deepEqual(await page.evaluate(snapshotLinkedInPage), { url: "about:blank", authenticated: false, authRequired: true });
  process.stdout.write("Snapshot DOM checks passed: readable content retained; form, script, hidden, dialog, and token content omitted; login and missing main refused.\n");
} finally {
  await browser.close();
}
