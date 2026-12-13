// Live presence over same-origin windows (BroadcastChannel path used by the static preview and
// the desktop app): a cursor moved in one page appears, labeled, in the other page on the same
// board. The web-host SSE path is covered by tools/test-web-live.mjs. The live board-sync checks
// at the end also use a local relay, started here so the earlier window-local checks stay as-is;
// the final check covers disconnect clearing members over that relay.
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const url = process.argv[2] || "http://127.0.0.1:1430/";
const results = [];
const errors = [];

// A throwaway relay on a free port: the board-sync section at the end points both pages at it
// through ky.settings.syncUrl. It is not configured until then, so the checks above keep using
// the window-local BroadcastChannel path.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const relayPort = await new Promise((resolve, reject) => {
  const probe = net.createServer();
  probe.once("error", reject);
  probe.listen(0, "127.0.0.1", () => {
    const chosen = probe.address().port;
    probe.close(() => resolve(chosen));
  });
});
const relayBase = `http://127.0.0.1:${relayPort}`;
const relayDataFile = path.join(os.tmpdir(), `khaoyu-presence-relay-${process.pid}-${Date.now()}.json`);
const relay = spawn(process.execPath, [path.join(root, "cloud", "relay.mjs")], {
  cwd: root,
  env: { ...process.env, PORT: String(relayPort), RELAY_DATA_FILE: relayDataFile },
  stdio: ["ignore", "pipe", "pipe"],
});
let relayLog = "";
relay.stdout.on("data", (chunk) => (relayLog += chunk.toString()));
relay.stderr.on("data", (chunk) => (relayLog += chunk.toString()));
process.on("exit", () => {
  try {
    relay.kill();
  } catch {}
});

async function waitForRelay() {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const response = await fetch(`${relayBase}/health`);
      if (response.ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`relay did not start:\n${relayLog}`);
}

await waitForRelay();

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
// Profile-only presence keeps an idle member listed, which creates a hidden cursor element; the
// check is that no cursor is actually shown before anyone moves.
check(
  "no remote cursors before anyone moves",
  (await pageB.locator(".mn-remote-cursor:not([hidden])").count()) === 0
);

await pageA.mouse.move(420, 320, { steps: 8 });
await pageB.waitForTimeout(900);
check("page B sees page A's cursor", (await pageB.locator(".mn-remote-cursor").count()) === 1);
const labelB = await pageB.locator(".mn-remote-cursor-name").first().innerText();
check("the remote cursor is labeled", labelB.trim().length > 0, labelB);

await pageB.mouse.move(560, 380, { steps: 8 });
await pageA.waitForTimeout(900);
check("page A sees page B's cursor", (await pageA.locator(".mn-remote-cursor").count()) === 1);

// Friends panel: the panel may start closed (or collapsed to its toggle header), so open it
// via its toggle only when the chat input is not already visible (toggling an open panel
// would close it again before the chat fill below).
async function ensurePresencePanelOpen(page) {
  const input = page.locator("[data-chat-input]").first();
  if (await input.isVisible().catch(() => false)) return;
  const toggle = page.locator("[data-presence-toggle]").first();
  if ((await toggle.count()) > 0) {
    await toggle.click({ timeout: 3000 }).catch(() => {});
    await page.waitForTimeout(300);
  }
}

async function presenceMembersInfo(page) {
  return page
    .evaluate(() => {
      const el = document.querySelector("[data-presence-members]");
      if (!el) return { exists: false, children: 0, lines: 0, text: "" };
      const nested = el.firstElementChild?.children?.length || 0;
      const text = (el.innerText || el.textContent || "").trim();
      return {
        exists: true,
        children: Math.max(el.children.length, nested),
        lines: text.split("\n").map((line) => line.trim()).filter(Boolean).length,
        text,
      };
    })
    .catch(() => ({ exists: false, children: 0, lines: 0, text: "" }));
}

async function sendPresenceChat(page, text) {
  await ensurePresencePanelOpen(page);
  const input = page.locator("[data-chat-input]").first();
  await input.fill(text, { timeout: 3000 });
  const send = page.locator("[data-chat-send]").first();
  if ((await send.count()) > 0) {
    await send.click({ timeout: 3000 });
  } else {
    await input.press("Enter");
  }
}

async function waitForChatText(page, text) {
  try {
    await page.waitForFunction(
      (value) => {
        const el = document.querySelector("[data-chat-messages]");
        return Boolean(el && (el.textContent || "").includes(value));
      },
      text,
      { timeout: 3000 }
    );
    return true;
  } catch {
    return false;
  }
}

async function presenceChatItem(page, text) {
  return page
    .evaluate((value) => {
      const item = [...document.querySelectorAll("[data-chat-message]")].find((el) =>
        (el.textContent || "").includes(value)
      );
      if (!item) return null;
      return {
        text: (item.innerText || item.textContent || "").trim(),
        isMine: item.classList.contains("is-mine"),
      };
    }, text)
    .catch(() => null);
}

check(
  "both pages show the friends panel with a toggle",
  (await pageA.locator("[data-presence-panel]").count()) === 1 &&
    (await pageB.locator("[data-presence-panel]").count()) === 1 &&
    (await pageA.locator("[data-presence-toggle]").count()) >= 1 &&
    (await pageB.locator("[data-presence-toggle]").count()) >= 1
);

await ensurePresencePanelOpen(pageA);
await ensurePresencePanelOpen(pageB);
const badgeCounts = await Promise.all([
  pageA.locator("[data-presence-count]").count(),
  pageB.locator("[data-presence-count]").count(),
]);
check("both pages show a presence count badge", badgeCounts[0] >= 1 && badgeCounts[1] >= 1, badgeCounts.join(","));

// The friends panel is docked on the right edge of the viewport and must not cover the tool
// rail on the left. Measure page A with the panel expanded so the rect includes its body.
await ensurePresencePanelOpen(pageA);
const panelRects = await pageA
  .evaluate(() => {
    const rectOf = (selector) => {
      const el = document.querySelector(selector);
      if (!el) return null;
      const rect = el.getBoundingClientRect();
      return { left: rect.left, right: rect.right, width: rect.width, height: rect.height };
    };
    return {
      panel: rectOf("[data-presence-panel]"),
      rail: rectOf(".mn-toolrail"),
      innerWidth: window.innerWidth,
    };
  })
  .catch(() => null);
check(
  "the friends panel is on the right side of the viewport",
  Boolean(
    panelRects?.panel &&
      panelRects.panel.left > panelRects.innerWidth / 2 &&
      panelRects.panel.right <= panelRects.innerWidth - 4
  ),
  panelRects?.panel
    ? `panel.left=${Math.round(panelRects.panel.left)} panel.right=${Math.round(panelRects.panel.right)} innerWidth=${panelRects.innerWidth}`
    : "panel not found"
);
check(
  "the friends panel does not cover the tool rail",
  Boolean(panelRects?.panel && panelRects?.rail && panelRects.panel.left >= panelRects.rail.right - 2),
  panelRects?.panel && panelRects?.rail
    ? `panel.left=${Math.round(panelRects.panel.left)} rail.right=${Math.round(panelRects.rail.right)}`
    : "panel or tool rail not found"
);

// Refresh both cursors so neither remote entry expires (5s TTL) before the member assertions.
await pageA.mouse.move(420, 320, { steps: 8 });
await pageB.waitForTimeout(900);
await pageB.mouse.move(560, 380, { steps: 8 });
await pageA.waitForTimeout(900);
await ensurePresencePanelOpen(pageA);
await ensurePresencePanelOpen(pageB);

const membersA = await presenceMembersInfo(pageA);
check("page A's members list includes You", membersA.text.includes("You"), membersA.text.slice(0, 120));

let membersBPollOk = false;
try {
  await pageB.waitForFunction(
    () => {
      const el = document.querySelector("[data-presence-members]");
      if (!el) return false;
      const nested = el.firstElementChild?.children?.length || 0;
      const lines = (el.innerText || el.textContent || "")
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
      return el.children.length >= 2 || nested >= 2 || lines.length >= 2;
    },
    null,
    { timeout: 3000 }
  );
  membersBPollOk = true;
} catch {
  membersBPollOk = false;
}
const membersB = await presenceMembersInfo(pageB);
check(
  "page B's members list has self and the remote member",
  membersBPollOk && (membersB.children >= 2 || membersB.lines >= 2),
  `children=${membersB.children} :: ${membersB.text.slice(0, 120)}`
);

let sentFromA = true;
try {
  await sendPresenceChat(pageA, "hello from A");
} catch {
  sentFromA = false;
}
check("page A can send a chat message", sentFromA);

await waitForChatText(pageA, "hello from A");
const ownItemOnA = await presenceChatItem(pageA, "hello from A");
check(
  "page A shows its own message marked is-mine",
  Boolean(ownItemOnA && ownItemOnA.isMine && ownItemOnA.text.includes("hello from A")),
  ownItemOnA?.text || "missing"
);

const receivedOnB = await waitForChatText(pageB, "hello from A");
const itemOnB = await presenceChatItem(pageB, "hello from A");
// B labels A by A's profile name (default "Guest" in the preview), not "You", so only the
// message text and the absence of is-mine are asserted here.
check(
  "page B receives page A's chat message",
  receivedOnB && Boolean(itemOnB && itemOnB.text.includes("hello from A")),
  itemOnB?.text || "missing"
);
check(
  "page B sees page A's message without is-mine",
  Boolean(itemOnB && !itemOnB.isMine),
  itemOnB?.text || "missing"
);

let sentFromB = true;
try {
  await sendPresenceChat(pageB, "reply from B");
} catch {
  sentFromB = false;
}
check("page B can send a chat message", sentFromB);

const replyOnA = await waitForChatText(pageA, "reply from B");
const replyItemOnA = await presenceChatItem(pageA, "reply from B");
check(
  "page A receives page B's reply without is-mine",
  replyOnA && Boolean(replyItemOnA && !replyItemOnA.isMine && replyItemOnA.text.includes("reply from B")),
  replyItemOnA?.text || "missing"
);

const bothOnA =
  (await presenceChatItem(pageA, "hello from A")) && (await presenceChatItem(pageA, "reply from B"));
const bothOnB =
  (await presenceChatItem(pageB, "hello from A")) && (await presenceChatItem(pageB, "reply from B"));
check("both chat messages persist in the DOM after the reply", Boolean(bothOnA && bothOnB));

// Other-board members: chat above is board-scoped, so this runs after it. Page B moves to a
// different board; page A must still list B as a member even though they are no longer on the
// same board. B's display name is the default "Guest" here (no profile set yet).
await ensurePresencePanelOpen(pageA);
const sharedBoardId = await pageB.evaluate(async () => (await import("/js/store.js")).state.board?.id || "");
const sideBoardId = await pageB
  .evaluate(async () => {
    const store = await import("/js/store.js");
    const doc = await store.createBoard("B Side Board");
    return doc?.id || store.state.board?.id || "";
  })
  .catch(() => "");
await pageB.mouse.move(560, 380, { steps: 8 });
await pageA.waitForTimeout(1000);
let otherBoardPollOk = false;
try {
  await pageA.waitForFunction(
    () => {
      const el = document.querySelector("[data-presence-members]");
      if (!el) return false;
      const nested = el.firstElementChild?.children?.length || 0;
      const lines = (el.innerText || el.textContent || "")
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
      return el.children.length >= 2 || nested >= 2 || lines.length >= 2;
    },
    null,
    { timeout: 3000 }
  );
  otherBoardPollOk = true;
} catch {
  otherBoardPollOk = false;
}
const otherBoardMembersA = await presenceMembersInfo(pageA);
check(
  "page A lists page B as a member while B is on a different board",
  Boolean(sideBoardId && sideBoardId !== sharedBoardId) &&
    otherBoardPollOk &&
    (otherBoardMembersA.children >= 2 || otherBoardMembersA.lines >= 2) &&
    otherBoardMembersA.text.includes("Guest"),
  `side=${sideBoardId} :: children=${otherBoardMembersA.children} :: ${otherBoardMembersA.text.slice(0, 120)}`
);
if (sharedBoardId) {
  await pageB.evaluate(async (id) => {
    const store = await import("/js/store.js");
    await store.openBoard(id);
  }, sharedBoardId);
  await pageB.waitForTimeout(500);
}

// Profile rename refresh: changing the profile name in settings and broadcasting the change
// must re-render page A's own members entry with the new name.
await ensurePresencePanelOpen(pageA);
await pageA.evaluate(() => {
  let settings = {};
  try {
    settings = JSON.parse(localStorage.getItem("ky.settings") || "{}") || {};
  } catch {}
  settings.profile = { ...(settings.profile || {}), name: "Renamed Person" };
  localStorage.setItem("ky.settings", JSON.stringify(settings));
  window.dispatchEvent(new CustomEvent("mn:settings-changed"));
});
await pageA.waitForTimeout(500);
const renamedMembersA = await presenceMembersInfo(pageA);
check(
  "page A's members list shows the renamed profile name",
  renamedMembersA.text.includes("Renamed Person"),
  renamedMembersA.text.slice(0, 120)
);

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

// Idle retention: B announces itself on A, then B's mouse stays still. Heartbeats must keep
// B in A's members list (members live 120s) while B's cursor on A hides after 6s idle. The wait
// is 15s so both the 6s cursor expiry and a much longer idle window are covered in one pass.
await ensurePresencePanelOpen(pageA);
await pageB.mouse.move(560, 380, { steps: 8 });
await pageA.waitForTimeout(800);
const baselineMembersA = await presenceMembersInfo(pageA);
const baselineRemoteCursor = await pageA
  .evaluate(() => {
    const el = document.querySelector(".mn-remote-cursor");
    const nameEl = el?.querySelector(".mn-remote-cursor-name");
    return { exists: Boolean(el), name: (nameEl?.textContent || "").trim() };
  })
  .catch(() => ({ exists: false, name: "" }));
const remoteMemberLabel =
  baselineRemoteCursor.name ||
  baselineMembersA.text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.includes("You") && !line.includes("Renamed Person"))[0] ||
  "Guest";
// From here until the idle assertions: do not move page B's mouse (or click on B), or the
// idle window resets.
await pageA.waitForTimeout(15000);
let idleRetentionPollOk = false;
try {
  await pageA.waitForFunction(
    (label) => {
      const el = document.querySelector("[data-presence-members]");
      if (!el) return false;
      const text = el.innerText || el.textContent || "";
      const nested = el.firstElementChild?.children?.length || 0;
      const lines = text.split("\n").map((line) => line.trim()).filter(Boolean);
      return text.includes(label) && (el.children.length >= 2 || nested >= 2 || lines.length >= 2);
    },
    remoteMemberLabel,
    { timeout: 3000 }
  );
  idleRetentionPollOk = true;
} catch {
  idleRetentionPollOk = false;
}
const idleMembersA = await presenceMembersInfo(pageA);
check(
  "page A still lists page B as a member while B's mouse is idle",
  idleMembersA.text.includes(remoteMemberLabel) &&
    (idleMembersA.children >= 2 || idleMembersA.lines >= 2),
  `poll=${idleRetentionPollOk} label=${remoteMemberLabel} :: before=${baselineMembersA.text.slice(0, 120)} :: after=${idleMembersA.text.slice(0, 120)}`
);
try {
  await pageA.waitForFunction(
    () => {
      const el = document.querySelector(".mn-remote-cursor");
      if (!el) return true;
      const style = getComputedStyle(el);
      return (
        el.hidden === true ||
        style.display === "none" ||
        style.visibility === "hidden" ||
        style.opacity === "0"
      );
    },
    null,
    { timeout: 3000 }
  );
} catch {}
const idleCursorOnA = await pageA
  .evaluate(() => {
    const el = document.querySelector(".mn-remote-cursor");
    if (!el) return { exists: false, hidden: true, visible: false };
    const style = getComputedStyle(el);
    const visible =
      el.hidden !== true &&
      style.display !== "none" &&
      style.visibility !== "hidden" &&
      style.opacity !== "0";
    return { exists: true, hidden: !visible, visible };
  })
  .catch(() => ({ exists: false, hidden: false, visible: false }));
check(
  "page B's cursor on page A is hidden while B is idle",
  idleCursorOnA.hidden === true && idleCursorOnA.visible === false,
  `exists=${idleCursorOnA.exists} hidden=${idleCursorOnA.hidden} visible=${idleCursorOnA.visible}`
);

// Avatar in the member row: B advertises an avatar data URL and A's row for B must render it
// as an <img> (B's own self row switching is not enough — the remote row on A is asserted).
await ensurePresencePanelOpen(pageA);
await pageB.evaluate(() => {
  let settings = {};
  try {
    settings = JSON.parse(localStorage.getItem("ky.settings") || "{}") || {};
  } catch {}
  settings.profile = {
    ...(settings.profile || {}),
    avatar: "data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==",
  };
  localStorage.setItem("ky.settings", JSON.stringify(settings));
  window.dispatchEvent(new CustomEvent("mn:settings-changed"));
});
await pageB.waitForTimeout(1200);
// Cover announcement paths that only re-send the profile on the next cursor/heartbeat tick:
// one B mouse move forces a fresh presence payload carrying the avatar.
await pageB.mouse.move(560, 380, { steps: 8 });
await pageA.waitForTimeout(800);
try {
  await pageA.waitForFunction(
    () => {
      const el = document.querySelector("[data-presence-members]");
      if (!el) return false;
      const rows = [...el.querySelectorAll(".mn-presence-member")];
      const remoteRows = rows.filter((row) => !row.classList.contains("is-self"));
      const candidates = remoteRows.length ? remoteRows : [...el.children];
      return candidates.some((row) => row.querySelector("img"));
    },
    null,
    { timeout: 3000 }
  );
} catch {}
const avatarRowOnA = await pageA
  .evaluate(() => {
    const el = document.querySelector("[data-presence-members]");
    if (!el) return { hasImg: false, src: "", rowText: "" };
    const rows = [...el.querySelectorAll(".mn-presence-member")];
    const remoteRows = rows.filter((row) => !row.classList.contains("is-self"));
    const candidates = remoteRows.length ? remoteRows : [...el.children];
    const row = candidates.find((candidate) => candidate.querySelector("img")) || candidates[0] || null;
    const img = row?.querySelector("img") || null;
    return {
      hasImg: Boolean(img),
      src: (img ? String(img.getAttribute("src") || img.src || "") : "").slice(0, 80),
      rowText: (row?.textContent || "").trim().slice(0, 80),
    };
  })
  .catch(() => ({ hasImg: false, src: "", rowText: "" }));
check(
  "page A's member row for page B shows B's avatar image",
  avatarRowOnA.hasImg,
  `row=${avatarRowOnA.rowText} :: src=${avatarRowOnA.src}`
);

// ------------------------------------------------------- live board sync on a relay
// Shared-board snapshots now publish continuously (even while a card is being edited) and the
// relay orders them by server-assigned revisions. Point both pages at the local relay only now,
// then drive the normal UI on B and assert A's DOM catches up inside a latency budget.
async function enableRelay(page) {
  await page.evaluate((relayUrl) => {
    let settings = {};
    try {
      settings = JSON.parse(localStorage.getItem("ky.settings") || "{}") || {};
    } catch {}
    settings.syncUrl = relayUrl;
    localStorage.setItem("ky.settings", JSON.stringify(settings));
    window.dispatchEvent(new CustomEvent("mn:settings-changed"));
  }, relayBase);
}

const syncBoardId = await pageA.evaluate(async () => (await import("/js/store.js")).state.board?.id || "");
const boardOnB = await pageB.evaluate(async () => (await import("/js/store.js")).state.board?.id || "");
if (syncBoardId && boardOnB !== syncBoardId) {
  await pageB.evaluate(async (id) => {
    await (await import("/js/store.js")).openBoard(id);
  }, syncBoardId);
  await pageB.waitForTimeout(600);
}
await enableRelay(pageA);
await enableRelay(pageB);
// Wait until the relay holds this board's snapshot: that proves the relay path is live before
// the latency checks start (each check below has its own tight budget).
let relayHasSnapshot = false;
for (let attempt = 0; attempt < 50 && !relayHasSnapshot; attempt += 1) {
  try {
    relayHasSnapshot = (
      await fetch(`${relayBase}/board/${encodeURIComponent(syncBoardId)}`)
    ).ok;
  } catch {}
  if (!relayHasSnapshot) await new Promise((resolve) => setTimeout(resolve, 100));
}
check("both pages sync the shared board through the relay", relayHasSnapshot, `board=${syncBoardId}`);
await pageA.waitForTimeout(1000);

// 1. A card created through B's normal UI (tool rail) appears on A inside 1200ms.
const cardsOnA = await pageA.locator(".mn-card").count();
const placementStart = Date.now();
await pageB.locator('.mn-tool[data-tool="note"]').click();
let placementSeen = false;
try {
  await pageA.waitForFunction(
    (before) => document.querySelectorAll(".mn-card").length > before,
    cardsOnA,
    { timeout: 1200 }
  );
  placementSeen = true;
} catch {}
const placementMs = Date.now() - placementStart;
const placedCardId = await pageB.evaluate(async () => {
  const selected = document.querySelector(".mn-card.is-selected")?.dataset.id;
  if (selected) return selected;
  const store = await import("/js/store.js");
  const cards = store.state.board?.cards || [];
  return cards[cards.length - 1]?.id || "";
});
check("page A sees a card placed on page B within 1200ms", placementSeen, `${placementMs}ms`);

// 2. Typing in B's open note editor reaches A inside 1500ms, while B keeps editing.
const cardSelector = placedCardId ? `.mn-card[data-id="${placedCardId}"]` : '.mn-card[data-type="note"]';
const fieldSelector = `${cardSelector} [data-field="text"]`;
await pageB.locator(fieldSelector).last().click();
await pageB
  .waitForFunction(
    (selector) => Boolean([...document.querySelectorAll(selector)].at(-1)?.isContentEditable),
    fieldSelector,
    { timeout: 2000 }
  )
  .catch(() => {});
const typedText = `remote typing ${Date.now()}`;
const typingStart = Date.now();
await pageB.keyboard.type(typedText);
let typingSeen = false;
try {
  await pageA.waitForFunction(
    (text) =>
      [...document.querySelectorAll('.mn-card [data-field="text"]')].some((el) =>
        (el.innerText || "").includes(text)
      ),
    typedText,
    { timeout: 1500 }
  );
  typingSeen = true;
} catch {}
const typingMs = Date.now() - typingStart;
const editorOpen = await pageB.evaluate(async (selector) => {
  const store = await import("/js/store.js");
  const field = [...document.querySelectorAll(selector)].at(-1);
  return Boolean(store.state.editing && field?.isContentEditable);
}, fieldSelector);
check(
  "page A sees page B's typing within 1500ms while B's editor stays open",
  typingSeen && editorOpen,
  `${typingMs}ms editorOpen=${editorOpen}`
);

// 3. Chat is not wiped when the board changes: send a message, then create a card.
const chatText = `chat survives board edits ${Date.now()}`;
try {
  await sendPresenceChat(pageA, chatText);
} catch {}
const chatOnA = await waitForChatText(pageA, chatText);
const chatOnB = await waitForChatText(pageB, chatText);
const cardsBeforeChatEdit = await pageA.locator(".mn-card").count();
await pageB.locator('.mn-tool[data-tool="note"]').click();
try {
  await pageA.waitForFunction(
    (before) => document.querySelectorAll(".mn-card").length > before,
    cardsBeforeChatEdit,
    { timeout: 3000 }
  );
} catch {}
const chatAfterEditA = await presenceChatItem(pageA, chatText);
const chatAfterEditB = await presenceChatItem(pageB, chatText);
check(
  "chat survives a board edit on both pages",
  Boolean(chatOnA && chatOnB && chatAfterEditA && chatAfterEditB),
  `A=${Boolean(chatAfterEditA)} B=${Boolean(chatAfterEditB)}`
);

// 4. A board created on B (with one card of content) shows up in A's board list within 5s, and B
// stays listed as a member while sitting on that different board.
let newBoardId = "";
try {
  await pageB.locator("#template-btn").click();
  await pageB.waitForTimeout(400);
  await pageB.locator("[data-local-new-board]").click();
  const previousId = syncBoardId;
  await pageB.waitForFunction(
    async (oldId) => (await import("/js/store.js")).state.board?.id !== oldId,
    previousId,
    { timeout: 3000 }
  );
  newBoardId = await pageB.evaluate(async () => (await import("/js/store.js")).state.board?.id || "");
  await pageB.locator('.mn-tool[data-tool="note"]').click();
  await pageB.waitForTimeout(400);
} catch {}
let newBoardListed = false;
const newBoardWaitStart = Date.now();
try {
  await pageA.waitForFunction(
    async (id) => ((await import("/js/store.js")).state.boards || []).some((board) => board.id === id),
    newBoardId,
    { timeout: 5000 }
  );
  newBoardListed = true;
} catch {}
const newBoardMs = Date.now() - newBoardWaitStart;
check(
  "page A's board list gains page B's new board within 5s",
  Boolean(newBoardId) && newBoardListed,
  `${newBoardMs}ms board=${newBoardId}`
);
let newBoardInPopover = false;
try {
  await pageA.locator("#template-btn").click();
  await pageA.waitForTimeout(400);
  newBoardInPopover =
    Boolean(newBoardId) &&
    (await pageA.locator(`.mn-workspace-popover [data-local-board="${newBoardId}"]`).count()) > 0;
} catch {}
let memberAcrossBoards = false;
try {
  await pageA.waitForFunction(
    () => {
      const el = document.querySelector("[data-presence-members]");
      if (!el) return false;
      const nested = el.firstElementChild?.children?.length || 0;
      const lines = (el.innerText || el.textContent || "")
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
      // The profile name is shared through localStorage, so both windows show the same name:
      // assert a self row plus the remote row instead of matching a specific label.
      return el.children.length >= 2 || nested >= 2 || lines.length >= 2;
    },
    null,
    { timeout: 3000 }
  );
  memberAcrossBoards = true;
} catch {}
check(
  "page A still lists page B as a member while B is on another board",
  newBoardInPopover && memberAcrossBoards,
  `popover=${newBoardInPopover} members=${memberAcrossBoards}`
);

// 5. Disconnect clears members over the relay. Same-context adaptation: both pages also hear
// each other over BroadcastChannel, and B's channel heartbeats would re-add B on A within one
// heartbeat of A disconnecting from the relay. Silence B's channel sends (its relay sends are
// unaffected) so this asserts the relay disconnect path in isolation, as it behaves between
// separate profiles. The pages share one ky.settings in this context, so clearing A's syncUrl
// also stops B reading a relay address; B's still-open relay stream does not matter because A
// closed its own. This is last, so A's syncUrl is not restored afterwards.
await ensurePresencePanelOpen(pageA);
await pageB
  .evaluate(() => {
    try {
      Object.defineProperty(BroadcastChannel.prototype, "postMessage", {
        configurable: true,
        writable: true,
        value: function () {},
      });
    } catch {}
  })
  .catch(() => {});
let listedBeforeDisconnect = false;
try {
  await pageA.waitForFunction(
    () => {
      const el = document.querySelector("[data-presence-members]");
      if (!el) return false;
      const rows = [...el.querySelectorAll(".mn-presence-member")];
      return rows.some((row) => !row.classList.contains("is-self"));
    },
    null,
    { timeout: 3000 }
  );
  listedBeforeDisconnect = true;
} catch {}
await pageA
  .evaluate(() => {
    let settings = {};
    try {
      settings = JSON.parse(localStorage.getItem("ky.settings") || "{}") || {};
    } catch {}
    settings.syncUrl = "";
    localStorage.setItem("ky.settings", JSON.stringify(settings));
    window.dispatchEvent(new CustomEvent("mn:settings-changed"));
  })
  .catch(() => {});
let clearedWithin3s = false;
try {
  await pageA.waitForFunction(
    () => {
      const el = document.querySelector("[data-presence-members]");
      if (!el) return true;
      const rows = [...el.querySelectorAll(".mn-presence-member")];
      if (rows.length) return rows.every((row) => row.classList.contains("is-self"));
      const lines = (el.innerText || el.textContent || "")
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
      return lines.length < 2;
    },
    null,
    { timeout: 3000 }
  );
  clearedWithin3s = true;
} catch {}
check(
  "clearing the relay address removes page B from page A's members within 3s",
  listedBeforeDisconnect && clearedWithin3s,
  `before=${listedBeforeDisconnect} cleared=${clearedWithin3s}`
);

check("no runtime errors", errors.length === 0, errors.join(" | ").slice(0, 200));

await browser.close();
relay.kill();
await new Promise((resolve) => setTimeout(resolve, 300));
try {
  fs.rmSync(relayDataFile, { force: true });
} catch {}
const failed = results.filter((entry) => !entry.ok).length;
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
