// The Select (mouse) tool pulls the board in every direction from empty canvas, while cards stay
// selectable and draggable - including a whole Shift-selection - and every move is undoable.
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

const emptyPoint = () =>
  page.evaluate(() => {
    const viewport = document.getElementById("viewport").getBoundingClientRect();
    for (let y = viewport.top + 90; y < viewport.bottom - 60; y += 24) {
      for (let x = viewport.left + 120; x < viewport.right - 60; x += 24) {
        const el = document.elementFromPoint(x, y);
        if (el && !el.closest(".mn-card, .mn-toolrail, .mn-topbar, .mn-zoom")) return { x, y };
      }
    }
    return null;
  });

const cardDoc = (card) => card.evaluate((el) => ({ left: el.style.left, top: el.style.top }));
const selectedCount = () => page.locator(".mn-card.is-selected").count();

// Two notes so a multi-selection can be dragged as one group.
await page.locator('.mn-tool[data-tool="note"]').click();
await page.waitForTimeout(500);
const idA = await page.locator('.mn-card[data-type="note"]').last().getAttribute("data-id");
await page.locator('.mn-tool[data-tool="note"]').click();
await page.waitForTimeout(500);
const idB = await page.locator('.mn-card[data-type="note"]').last().getAttribute("data-id");
check("two note cards exist for the drag checks", Boolean(idA && idB && idA !== idB));

const cardA = page.locator(`.mn-card[data-id="${idA}"]`);
const cardB = page.locator(`.mn-card[data-id="${idB}"]`);

const empty = await emptyPoint();
check("an empty canvas point is available", Boolean(empty), JSON.stringify(empty));
await page.mouse.click(empty.x, empty.y);
await page.waitForTimeout(200);

const selectTool = page.locator('.mn-tool[data-tool="select"]');
check("the rail offers a Select tool", (await selectTool.count()) === 1);
check(
  "the Select tool is labelled",
  (await selectTool.locator(".mn-tool-label").innerText()).trim() === "Select"
);

await selectTool.click();
await page.waitForTimeout(200);

const armed = await page.evaluate(() => ({
  viewport: document.getElementById("viewport").classList.contains("is-pan-tool"),
  button: document.querySelector('.mn-tool[data-tool="select"]').classList.contains("is-selected-tool"),
  cursor: getComputedStyle(document.getElementById("viewport")).cursor,
}));
check("selecting the tool arms pan mode", armed.viewport && armed.button, JSON.stringify(armed));
check("the armed canvas shows a grab cursor", armed.cursor === "grab", armed.cursor);

// ---------------------------------------------------------------- empty canvas pans both axes
const panBefore = await cardA.boundingBox();
const panDocBefore = await cardDoc(cardA);
const dx = -150;
const dy = -95;
await page.mouse.move(empty.x, empty.y);
await page.mouse.down();
await page.mouse.move(empty.x + dx, empty.y + dy, { steps: 14 });
await page.mouse.up();
await page.waitForTimeout(400);

const panAfter = await cardA.boundingBox();
const movedX = Math.round(panAfter.x - panBefore.x);
const movedY = Math.round(panAfter.y - panBefore.y);
check(
  "left drag on empty canvas pans horizontally and vertically",
  Math.abs(movedX - dx) <= 4 && Math.abs(movedY - dy) <= 4,
  JSON.stringify({ movedX, movedY })
);
check(
  "panning does not move the card in the document",
  JSON.stringify(await cardDoc(cardA)) === JSON.stringify(panDocBefore),
  JSON.stringify({ panDocBefore, now: await cardDoc(cardA) })
);
check("panning does not start a marquee selection", (await selectedCount()) === 0);

// ---------------------------------------------------------------- cards stay draggable
const dragBefore = await cardA.boundingBox();
const dragDocBefore = await cardDoc(cardA);
await page.mouse.move(dragBefore.x + 30, dragBefore.y + 12);
await page.mouse.down();
await page.mouse.move(dragBefore.x + 30 + 90, dragBefore.y + 12 + 60, { steps: 12 });
await page.mouse.up();
await page.waitForTimeout(400);

const dragAfter = await cardA.boundingBox();
check(
  "dragging a card moves it while the tool is armed",
  Math.abs(dragAfter.x - dragBefore.x - 90) <= 4 && Math.abs(dragAfter.y - dragBefore.y - 60) <= 4,
  JSON.stringify({
    dx: Math.round(dragAfter.x - dragBefore.x),
    dy: Math.round(dragAfter.y - dragBefore.y),
  })
);
check(
  "the dragged card keeps its new position in the document",
  JSON.stringify(await cardDoc(cardA)) !== JSON.stringify(dragDocBefore),
  JSON.stringify(await cardDoc(cardA))
);
check("dragging a card selects it", (await selectedCount()) === 1);

await page.keyboard.press("Control+z");
await page.waitForTimeout(400);
const undoBox = await cardA.boundingBox();
check(
  "Ctrl+Z undoes the card move",
  Math.abs(undoBox.x - dragBefore.x) <= 4 && Math.abs(undoBox.y - dragBefore.y) <= 4,
  JSON.stringify({ x: Math.round(undoBox.x - dragBefore.x), y: Math.round(undoBox.y - dragBefore.y) })
);

// ---------------------------------------------------------------- multi-selection drags as one
const boxA = await cardA.boundingBox();
const boxB = await cardB.boundingBox();
await page.keyboard.down("Shift");
await page.mouse.click(boxA.x + 30, boxA.y + 12);
await page.mouse.click(boxB.x + 30, boxB.y + 12);
await page.keyboard.up("Shift");
await page.waitForTimeout(250);
check("Shift-click selects several cards", (await selectedCount()) === 2, String(await selectedCount()));

const groupA = await cardA.boundingBox();
const groupB = await cardB.boundingBox();
await page.mouse.move(groupA.x + 30, groupA.y + 12);
await page.mouse.down();
await page.mouse.move(groupA.x + 30 + 70, groupA.y + 12 + 40, { steps: 12 });
await page.mouse.up();
await page.waitForTimeout(400);

const groupAAfter = await cardA.boundingBox();
const groupBAfter = await cardB.boundingBox();
const deltaA = {
  x: Math.round(groupAAfter.x - groupA.x),
  y: Math.round(groupAAfter.y - groupA.y),
};
const deltaB = {
  x: Math.round(groupBAfter.x - groupB.x),
  y: Math.round(groupBAfter.y - groupB.y),
};
check(
  "dragging one selected card moves the whole selection",
  Math.abs(deltaA.x - 70) <= 4 &&
    Math.abs(deltaA.y - 40) <= 4 &&
    Math.abs(deltaB.x - 70) <= 4 &&
    Math.abs(deltaB.y - 40) <= 4,
  JSON.stringify({ deltaA, deltaB })
);

// A click (no drag) on empty canvas clears the selection without moving anything.
const emptyNow = await emptyPoint();
check("an empty canvas point is available after panning", Boolean(emptyNow), JSON.stringify(emptyNow));
const boardBeforeClick = await cardA.evaluate((el) => ({ left: el.style.left, top: el.style.top }));
await page.mouse.click(emptyNow.x, emptyNow.y);
await page.waitForTimeout(250);
check("clicking empty canvas clears the selection", (await selectedCount()) === 0);
check(
  "clicking empty canvas does not move the board",
  JSON.stringify(await cardA.evaluate((el) => ({ left: el.style.left, top: el.style.top }))) ===
    JSON.stringify(boardBeforeClick)
);

await page.keyboard.press("Control+z");
await page.waitForTimeout(400);
const restoredA = await cardA.boundingBox();
const restoredB = await cardB.boundingBox();
check(
  "Ctrl+Z undoes the whole group move",
  Math.abs(restoredA.x - groupA.x) <= 4 &&
    Math.abs(restoredA.y - groupA.y) <= 4 &&
    Math.abs(restoredB.x - groupB.x) <= 4 &&
    Math.abs(restoredB.y - groupB.y) <= 4,
  JSON.stringify({
    a: { x: Math.round(restoredA.x - groupA.x), y: Math.round(restoredA.y - groupA.y) },
    b: { x: Math.round(restoredB.x - groupB.x), y: Math.round(restoredB.y - groupB.y) },
  })
);

// Shift + drag on empty canvas still draws a marquee instead of panning.
const empty2 = await emptyPoint();
const beforeMarquee = await cardA.boundingBox();
await page.keyboard.down("Shift");
await page.mouse.move(empty2.x, empty2.y);
await page.mouse.down();
await page.mouse.move(empty2.x + 60, empty2.y + 60, { steps: 6 });
const marqueeVisible = (await page.locator(".mn-marquee").count()) === 1;
await page.mouse.up();
await page.keyboard.up("Shift");
await page.waitForTimeout(300);
const afterMarquee = await cardA.boundingBox();
check("Shift + drag still marquees while the tool is armed", marqueeVisible);
check(
  "Shift + drag does not pan the board",
  Math.abs(afterMarquee.x - beforeMarquee.x) < 1 && Math.abs(afterMarquee.y - beforeMarquee.y) < 1,
  JSON.stringify({
    dx: Math.round(afterMarquee.x - beforeMarquee.x),
    dy: Math.round(afterMarquee.y - beforeMarquee.y),
  })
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
