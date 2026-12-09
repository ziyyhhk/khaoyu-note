// Text tool: a boxless plain-text card, plus the font family and font size controls that appear
// while editing it. Fonts beyond the bundled ones need a download or an import, so this suite only
// exercises the bundled font path; the download path needs the network.
import { chromium } from "playwright";

const url = process.argv[2] || "http://127.0.0.1:1430/";
const results = [];
const errors = [];

function check(name, condition, detail = "") {
  results.push({ name, ok: Boolean(condition) });
  console.log(`${condition ? "PASS" : "FAIL"}  ${name}${detail ? "  ::  " + detail : ""}`);
}

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
page.on("pageerror", (error) => errors.push("pageerror: " + error.message));

await page.goto(url, { waitUntil: "load" });
await page.waitForTimeout(1600);

const textTool = page.locator('.mn-tool[data-tool="text"]');
check("the rail offers a Text tool", (await textTool.count()) === 1);
check(
  "the Text tool is labelled",
  (await textTool.locator(".mn-tool-label").innerText()).trim() === "Text"
);
check("the Text tool has a T icon", (await textTool.locator("svg").count()) === 1);

await textTool.click();
await page.waitForTimeout(500);
const card = page.locator(".mn-card-text").last();
check("the Text tool creates a text card", (await card.count()) === 1);
const cardId = await card.getAttribute("data-id");

const chrome = await card.evaluate((el) => {
  const style = getComputedStyle(el);
  return {
    background: style.backgroundColor,
    shadow: style.boxShadow,
    border: style.borderTopWidth,
  };
});
check(
  "the text card has no box, border or shadow",
  chrome.background === "rgba(0, 0, 0, 0)" && chrome.shadow === "none" && chrome.border === "0px",
  JSON.stringify(chrome)
);

const bar = page.locator(".mn-context-bar");
check("the text toolbar offers a font menu", (await bar.locator("[data-font-menu]").count()) === 1);
check("the text toolbar offers size controls", (await bar.locator("[data-font-size]").count()) === 2);

await page.keyboard.type("Plain words on the board");
await page.waitForTimeout(250);
check(
  "typing fills the text card",
  (await card.innerText()).includes("Plain words on the board"),
  (await card.innerText()).slice(0, 40)
);

// ---------------------------------------------------------------- font size
const sizeBefore = await card
  .locator(".mn-plain-text")
  .evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
await bar.locator('[data-font-size="1"]').click();
await page.waitForTimeout(250);
const sizeAfter = await card
  .locator(".mn-plain-text")
  .evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
const sizeField = await page.evaluate(async (id) => {
  const store = await import("/js/store.js");
  return store.state.board.cards.find((entry) => entry.id === id)?.fontSize;
}, cardId);
check(
  "A+ grows the text and stores the size on the card",
  sizeAfter === sizeBefore + 1 && sizeField === sizeAfter,
  JSON.stringify({ sizeBefore, sizeAfter, sizeField })
);

await bar.locator('[data-font-size="-1"]').click();
await page.waitForTimeout(250);
const sizeBack = await card
  .locator(".mn-plain-text")
  .evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
check("A- shrinks the text back", sizeBack === sizeBefore, String(sizeBack));

// ---------------------------------------------------------------- font family
await bar.locator("[data-font-menu]").click();
await page.waitForTimeout(300);
const dialog = page.locator(".mn-font-dialog");
check("the font menu opens a dialog", (await dialog.count()) === 1);
const rows = await dialog.locator(".mn-font-row").count();
check("the font catalog offers at least 100 fonts", rows >= 100, String(rows));

await dialog.locator(".mn-font-search").fill("space mono");
await page.waitForTimeout(200);
const filtered = await dialog.locator(".mn-font-row").count();
check("the font search filters the catalog", filtered === 1, String(filtered));
check(
  "a bundled font is ready to use",
  (await dialog.locator('[data-font-pick="Space Mono"]').count()) === 1
);
await dialog.locator('[data-font-pick="Space Mono"]').click();
await page.waitForTimeout(300);
check("choosing a font closes the dialog", (await page.locator(".mn-font-dialog").count()) === 0);
const familyState = await page.evaluate(async (id) => {
  const store = await import("/js/store.js");
  const entry = store.state.board.cards.find((cardEntry) => cardEntry.id === id);
  const el = document.querySelector(`.mn-card[data-id="${id}"] .mn-plain-text`);
  return { family: entry?.fontFamily, computed: getComputedStyle(el).fontFamily };
}, cardId);
check(
  "the chosen font is stored and applied",
  familyState.family === "Space Mono" && familyState.computed.includes("Space Mono"),
  JSON.stringify(familyState)
);

// ---------------------------------------------------------------- custom RGB color
await bar.locator('[data-color-custom="text"]').click();
await page.waitForTimeout(500);
const colorPop = page.locator(".mn-color-pop");
check("the custom color popover stays open", (await colorPop.count()) === 1);
check(
  "the popover offers hue and RGB sliders",
  (await colorPop.locator('[data-role="hue"]').count()) === 1 &&
    (await colorPop.locator('[data-role="rgb-r"]').count()) === 1 &&
    (await colorPop.locator('[data-role="rgb-g"]').count()) === 1 &&
    (await colorPop.locator('[data-role="rgb-b"]').count()) === 1
);
await colorPop.locator('[data-role="hex"]').fill("7b4fb0");
await page.waitForTimeout(400);
check("the popover stays open while picking", (await colorPop.count()) === 1);
const customColorState = await page.evaluate(async (id) => {
  const store = await import("/js/store.js");
  const entry = store.state.board.cards.find((cardEntry) => cardEntry.id === id);
  const el = document.querySelector(`.mn-card[data-id="${id}"] .mn-plain-text`);
  return { textColor: entry?.textColor, computed: getComputedStyle(el).color };
}, cardId);
check(
  "a custom RGB color is stored and applied",
  customColorState.textColor?.toUpperCase() === "#7B4FB0" &&
    customColorState.computed === "rgb(123, 79, 176)",
  JSON.stringify(customColorState)
);
await page.keyboard.press("Escape");
await page.waitForTimeout(300);
check("Escape closes the custom color popover", (await page.locator(".mn-color-pop").count()) === 0);

// ---------------------------------------------------------------- persistence
await page.reload({ waitUntil: "load" });
await page.waitForTimeout(1600);
const reloaded = page.locator(`.mn-card[data-id="${cardId}"] .mn-plain-text`);
const persisted = await reloaded.evaluate((el) => ({
  family: getComputedStyle(el).fontFamily,
  size: parseFloat(getComputedStyle(el).fontSize),
  text: el.innerText,
}));
check(
  "font family, size and text survive a reload",
  persisted.family.includes("Space Mono") &&
    persisted.size === sizeBefore &&
    persisted.text.includes("Plain words"),
  JSON.stringify(persisted)
);

// ---------------------------------------------------------------- draw custom color
// After reload nothing is selected, so arm the Draw tool to bring its toolbar (and picker) up.
await page.locator('.mn-tool[data-tool="draw"]').click();
await page.waitForTimeout(400);
const drawBar = page.locator(".mn-context-bar");
await drawBar.locator('[data-color-custom="draw"]').click();
await page.waitForTimeout(500);
const drawPop = page.locator(".mn-color-pop");
check("the draw custom color popover stays open", (await drawPop.count()) === 1);
await drawPop.locator('[data-role="hex"]').fill("2b6cb0");
await page.waitForTimeout(400);
const drawColor = await page.evaluate(async () => {
  const store = await import("/js/store.js");
  return store.state.drawColor;
});
check(
  "the draw custom color is kept",
  drawColor?.toUpperCase() === "#2B6CB0" && (await drawPop.count()) === 1,
  String(drawColor)
);
await page.keyboard.press("Escape");
await page.waitForTimeout(300);

check("no runtime errors", errors.length === 0, errors.join(" | ").slice(0, 200));

await browser.close();
const failed = results.filter((entry) => !entry.ok).length;
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
