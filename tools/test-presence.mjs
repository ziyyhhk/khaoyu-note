// Live presence over same-origin windows (BroadcastChannel path used by the static preview and
// the desktop app): a cursor moved in one page appears, labeled, in the other page on the same
// board. The web-host SSE path is covered by tools/test-web-live.mjs.
import { chromium } from "playwright";

const url = process.argv[2] || "http://127.0.0.1:1430/";
const results = [];
const errors = [];

function check(name, condition, detail = "") {
  results.push({ name, ok: Boolean(condition) });
  console.log(`${condition ? "PASS" : "FAIL"}  ${name}${detail ? "  ::  " + detail : ""}`);
}

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const pageA = await context.newPage();
const pageB = await context.newPage();
for (const page of [pageA, pageB]) {
  page.on("pageerror", (error) => errors.push("pageerror: " + error.message));
  await page.goto(url, { waitUntil: "load" });
  await page.waitForTimeout(1600);
  await page.waitForFunction(async () => Boolean((await import("/js/store.js")).state.board), null, {
    timeout: 10000,
  });
}

check("both pages offer the share button", (await pageA.locator("#share-btn").count()) === 1 && (await pageB.locator("#share-btn").count()) === 1);
check("no remote cursors before anyone moves", (await pageB.locator(".mn-remote-cursor").count()) === 0);

await pageA.mouse.move(420, 320, { steps: 8 });
await pageB.waitForTimeout(900);
check("page B sees page A's cursor", (await pageB.locator(".mn-remote-cursor").count()) === 1);
const labelB = await pageB.locator(".mn-remote-cursor-name").first().innerText();
check("the remote cursor is labeled", labelB.trim().length > 0, labelB);

await pageB.mouse.move(560, 380, { steps: 8 });
await pageA.waitForTimeout(900);
check("page A sees page B's cursor", (await pageA.locator(".mn-remote-cursor").count()) === 1);

// Share copies a board link for this board onto the clipboard.
await pageA.evaluate(() => {
  window.__copiedLink = null;
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: (text) => {
        window.__copiedLink = text;
        return Promise.resolve();
      },
    },
  });
});
await pageA.locator("#share-btn").click();
await pageA.waitForTimeout(400);
check(
  "the share menu offers link, save-file and open-file actions",
  (await pageA.locator(".mn-share-menu .mn-share-item").count()) === 3
);
await pageA.locator(".mn-share-item", { hasText: "Copy board link" }).click();
await pageA.waitForTimeout(400);
const copied = await pageA.evaluate(() => window.__copiedLink);
const boardId = await pageA.evaluate(async () => (await import("/js/store.js")).state.board.id);
check(
  "share copies a link to the current board",
  typeof copied === "string" && copied.includes(`board=${boardId}`),
  String(copied)
);

check("no runtime errors", errors.length === 0, errors.join(" | ").slice(0, 200));

await browser.close();
const failed = results.filter((entry) => !entry.ok).length;
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
