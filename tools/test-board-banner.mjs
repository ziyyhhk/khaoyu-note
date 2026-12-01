// Regression test: a nested board card can carry an imported banner and icon image, and falls back
// to the generated board preview when the banner is removed.
import { chromium } from "playwright";

const url = process.argv[2] || "http://127.0.0.1:1430/";
const results = [];
const errors = [];

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z4YwAAAAASUVORK5CYII=",
  "base64"
);

function check(name, condition, detail = "") {
  results.push({ name, ok: Boolean(condition) });
  console.log(`${condition ? "PASS" : "FAIL"}  ${name}${detail ? "  ::  " + detail : ""}`);
}

async function openCardMenu(page, text) {
  await page.evaluate(() => {
    const card = document.querySelector('.mn-card[data-type="board"] .mn-board-card');
    const rect = card.getBoundingClientRect();
    card.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: rect.x + 20,
        clientY: rect.y + 20,
      })
    );
  });
  await page.waitForTimeout(250);
  await page.evaluate((label) => {
    const item = [...document.querySelectorAll(".mn-menu-item")].find((element) =>
      element.textContent.includes(label)
    );
    item?.click();
  }, text);
}

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
page.on("pageerror", (error) => errors.push("pageerror: " + error.message));

await page.goto(url, { waitUntil: "load" });
await page.waitForTimeout(1500);

const card = page.locator('.mn-card[data-type="board"] .mn-board-card').first();
check("a nested board card exists", (await card.count()) === 1);

const preview = card.locator(".mn-board-preview");
check(
  "the generated preview is the default",
  !(await preview.getAttribute("class")).includes("has-image")
);

await openCardMenu(page, "Add banner image");
await page.locator('input[type="file"]').setInputFiles({
  name: "banner.png",
  mimeType: "image/png",
  buffer: png,
});
await page.waitForTimeout(900);

const banner = preview.locator("img.mn-board-preview-image");
check(
  "the imported banner replaces the generated preview",
  (await banner.count()) === 1 &&
    (await banner.isVisible()) &&
    (await preview.getAttribute("class")).includes("has-image")
);
check("the banner is large enough to read as a banner", ((await banner.boundingBox())?.height || 0) >= 80);
check("the banner has a change affordance", (await card.locator(".mn-board-banner-edit").count()) === 1);

await openCardMenu(page, "Add icon image");
await page.locator('input[type="file"]').setInputFiles({
  name: "icon.png",
  mimeType: "image/png",
  buffer: png,
});
await page.waitForTimeout(900);

const iconButton = card.locator(".mn-board-meta-icon");
const iconImage = iconButton.locator("img.mn-board-meta-icon-image");
check("the imported icon renders an image", (await iconImage.count()) === 1 && (await iconImage.isVisible()));
const iconBox = await iconButton.boundingBox();
check(
  "the board icon is large",
  // The board can be zoomed below 1:1, so allow a small margin below the 44 px CSS size.
  (iconBox?.width || 0) >= 35 && (iconBox?.height || 0) >= 35,
  `${iconBox?.width}x${iconBox?.height}`
);

const boardId = await page.evaluate(() => localStorage.getItem("ky.lastBoard"));
const stored = await page.evaluate((id) => {
  const doc = JSON.parse(localStorage.getItem("ky.board." + id));
  return doc.cards.find((item) => item.type === "board");
}, boardId);
check("banner and icon are persisted in the board document", Boolean(stored?.banner && stored?.icon));

await page.reload({ waitUntil: "load" });
await page.waitForTimeout(1500);
check(
  "both images survive a reload",
  (await page.locator(".mn-board-preview.has-image img").count()) === 1 &&
    (await page.locator(".mn-board-meta-icon.has-image img").count()) === 1
);

await openCardMenu(page, "Remove banner image");
await page.waitForTimeout(700);
const restored = page.locator('.mn-card[data-type="board"] .mn-board-preview').first();
const restoredClass = await restored.getAttribute("class");
check(
  "removing the banner restores the generated preview",
  !restoredClass.includes("has-image") &&
    (await restored.locator(".mn-project-shape, .mn-project-preview-empty").count()) > 0,
  restoredClass
);

check("no runtime errors", errors.length === 0, errors.join(" | ").slice(0, 300));

await browser.close();
const failed = results.filter((entry) => !entry.ok).length;
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
