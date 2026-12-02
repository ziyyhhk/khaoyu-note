// The Select (mouse) tool arms drag-to-pan: holding the left button moves the board in every
// direction without moving cards or starting a marquee selection.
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

await page.locator('.mn-tool[data-tool="note"]').click();
await page.waitForTimeout(500);

const card = page.locator('.mn-card[data-type="note"]').last();
const boxBefore = await card.boundingBox();
const worldBefore = await card.evaluate((el) => ({ left: el.style.left, top: el.style.top }));

const selectTool = page.locator('.mn-tool[data-tool="select"]');
check("the rail offers a Select tool", (await selectTool.count()) === 1);
check(
  "the Select tool is labelled",
  (await selectTool.locator(".mn-tool-label").innerText()).trim() === "Select"
);

const empty = await page.evaluate(() => {
  const viewport = document.getElementById("viewport").getBoundingClientRect();
  for (let y = viewport.top + 90; y < viewport.bottom - 60; y += 24) {
    for (let x = viewport.left + 120; x < viewport.right - 60; x += 24) {
      const el = document.elementFromPoint(x, y);
      if (el && !el.closest(".mn-card, .mn-toolrail, .mn-topbar, .mn-zoom")) return { x, y };
    }
  }
  return null;
});
check("an empty canvas point is available", Boolean(empty), JSON.stringify(empty));

// A freshly created note starts selected and focused; click empty canvas to clear it so the
// marquee check below is meaningful. (Escape is swallowed by the focused note field.)
await page.mouse.click(empty.x, empty.y);
await page.waitForTimeout(150);

await selectTool.click();
await page.waitForTimeout(200);

const armed = await page.evaluate(() => ({
  viewport: document.getElementById("viewport").classList.contains("is-pan-tool"),
  button: document.querySelector('.mn-tool[data-tool="select"]').classList.contains("is-selected-tool"),
  cursor: getComputedStyle(document.getElementById("viewport")).cursor,
}));
check("selecting the tool arms pan mode", armed.viewport && armed.button, JSON.stringify(armed));
check("the armed canvas shows a grab cursor", armed.cursor === "grab", armed.cursor);

const dx = -150;
const dy = -95;
await page.mouse.move(empty.x, empty.y);
await page.mouse.down();
await page.mouse.move(empty.x + dx, empty.y + dy, { steps: 14 });
await page.mouse.up();
await page.waitForTimeout(400);

const boxAfter = await card.boundingBox();
const worldAfter = await card.evaluate((el) => ({ left: el.style.left, top: el.style.top }));
const movedX = Math.round(boxAfter.x - boxBefore.x);
const movedY = Math.round(boxAfter.y - boxBefore.y);
check(
  "left drag pans the board horizontally and vertically",
  Math.abs(movedX - dx) <= 4 && Math.abs(movedY - dy) <= 4,
  JSON.stringify({ movedX, movedY })
);
check(
  "panning does not move the card in the document",
  worldAfter.left === worldBefore.left && worldAfter.top === worldBefore.top,
  JSON.stringify({ worldBefore, worldAfter })
);
check(
  "panning does not start a marquee selection",
  (await page.locator(".mn-card.is-selected").count()) === 0
);

// Dragging from on top of a card must pan as well instead of dragging the card.
await page.locator('.mn-tool[data-tool="note"]').click();
await page.waitForTimeout(400);
const second = page.locator('.mn-card[data-type="note"]').last();
const secondBox = await second.boundingBox();
const secondWorld = await second.evaluate((el) => ({ left: el.style.left, top: el.style.top }));
await selectTool.click();
await page.waitForTimeout(200);
const fromCard = { x: secondBox.x + secondBox.width / 2, y: secondBox.y + 24 };
await page.mouse.move(fromCard.x, fromCard.y);
await page.mouse.down();
await page.mouse.move(fromCard.x + 90, fromCard.y + 60, { steps: 10 });
await page.mouse.up();
await page.waitForTimeout(400);
const secondAfter = await second.boundingBox();
const secondWorldAfter = await second.evaluate((el) => ({ left: el.style.left, top: el.style.top }));
check(
  "dragging from a card also pans when the tool is armed",
  Math.abs(secondAfter.x - secondBox.x - 90) <= 4 &&
    Math.abs(secondAfter.y - secondBox.y - 60) <= 4,
  JSON.stringify({ dx: Math.round(secondAfter.x - secondBox.x), dy: Math.round(secondAfter.y - secondBox.y) })
);
check(
  "the card under the pointer keeps its document position",
  secondWorld.left === secondWorldAfter.left && secondWorld.top === secondWorldAfter.top,
  JSON.stringify({ secondWorld, secondWorldAfter })
);

await page.keyboard.press("Escape");
await page.waitForTimeout(200);
const disarmed = await page.evaluate(() => ({
  viewport: document.getElementById("viewport").classList.contains("is-pan-tool"),
  button: document.querySelector('.mn-tool[data-tool="select"]').classList.contains("is-selected-tool"),
}));
check("Escape returns to normal selection", !disarmed.viewport && !disarmed.button, JSON.stringify(disarmed));

check("no runtime errors", errors.length === 0, errors.join(" | ").slice(0, 200));

await browser.close();
const failed = results.filter((entry) => !entry.ok).length;
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
