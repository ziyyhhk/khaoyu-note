// Comment identity: a new comment stores the local profile name/color
// (settings profile) and the device id instead of a hardcoded "You"; a comment
// from this device renders with the label "You" and the profile avatar, while
// another author's comment renders their own name and color.
//
// Selectors follow the landed implementation (render.js comment branch:
// ".mn-msg" rows with an "is-mine" class, ".mn-msg-author" label, ".mn-msg
// .mn-avatar" avatar with an inline background), with fallbacks for the
// alternate class names ".mn-comment-message" / ".mn-comment-author" /
// ".mn-comment-avatar" / "[data-message-id]" should those return. Rendering
// checks read the visible text of the comment card (the popup in
// comments-panel.js applies the same mine/label rule, but is not asserted).
import { chromium } from "playwright";

const url = process.argv[2] || "http://127.0.0.1:1430/";
const PROFILE = { name: "Test Person", color: "#D64545", avatar: "" };
const MY_TEXT = "My identity check message";
const FRIEND_TEXT = "hello from friend";
const FRIEND = { author: "Friend Name", authorColor: "#2F8F46", authorId: "someone-else" };
const results = [];
const errors = [];

function check(name, condition, detail = "") {
  results.push({ name, ok: Boolean(condition) });
  console.log(`${condition ? "PASS" : "FAIL"}  ${name}${detail ? "  ::  " + detail : ""}`);
}

const sameColor = (a, b) => String(a || "").toLowerCase() === String(b || "").toLowerCase();
const avatarBgVisible = (info) =>
  Boolean(info?.avatarBg && info.avatarBg !== "transparent" && info.avatarBg !== "rgba(0, 0, 0, 0)");
const avatarHasColor = (info, hex) =>
  Boolean(info && (info.avatarInlineBg || "").toLowerCase().includes(hex.toLowerCase()));

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
page.on("pageerror", (error) => errors.push("pageerror: " + error.message));

// Seed the profile before the app boots. initSettings() loads settings through
// bridge.getSetting("ui_settings") (localStorage key "ky.setting.ui_settings"
// in the browser preview), while model.localIdentity() reads "ky.settings"
// directly, so both keys get the same payload. This runs on every navigation.
await page.addInitScript((payload) => {
  localStorage.setItem("ky.settings", JSON.stringify(payload));
  localStorage.setItem("ky.setting.ui_settings", JSON.stringify(payload));
}, { profile: PROFILE });

await page.goto(url, { waitUntil: "load" });
await page.waitForTimeout(1600);

// A fresh web host database shows the first-run account gate (same guard as
// tools/test-ui.mjs); the static preview has no host and skips it.
const accountGate = page.locator(".mn-onboard-overlay");
if (await accountGate.count()) {
  const setupForm = accountGate.locator('[data-role="setup-form"]');
  if (await setupForm.count()) {
    await setupForm.locator('input[name="username"]').fill("owner");
    await setupForm.locator('input[name="email"]').fill("owner@localhost");
    await setupForm.locator('input[name="firstName"]').fill("Owner");
    await setupForm.locator('input[name="password"]').fill("correct horse battery staple");
    await setupForm.locator('input[name="confirmPassword"]').fill("correct horse battery staple");
    await accountGate.locator('[data-role="create-admin"]').click();
    await page.waitForTimeout(1600);
  }
}

async function waitForBoard() {
  try {
    await page.waitForFunction(async () => Boolean((await import("/js/store.js")).state.board), null, {
      timeout: 10000,
    });
    return true;
  } catch {
    return false;
  }
}
check("a board loads", await waitForBoard());

async function readSettingsProfile() {
  return page
    .evaluate(async () => {
      const settings = await import("/js/settings.js");
      const profile = settings.getSettings()?.profile || {};
      return { name: profile.name || "", color: profile.color || "", avatar: profile.avatar || "" };
    })
    .catch(() => null);
}

// If the seeded profile did not stick (initSettings merged defaults over it,
// or the web host served stored ui_settings), re-seed both localStorage keys
// and the bridge setting, then reload once.
let profile = await readSettingsProfile();
if (profile?.name !== PROFILE.name) {
  await page.evaluate(async (seed) => {
    const settings = await import("/js/settings.js");
    const bridge = await import("/js/bridge.js");
    const merged = { ...settings.getSettings(), profile: seed };
    localStorage.setItem("ky.settings", JSON.stringify(merged));
    localStorage.setItem("ky.setting.ui_settings", JSON.stringify(merged));
    try {
      await bridge.setSetting("ui_settings", JSON.stringify(merged));
    } catch {
      /* preview fallback above already covered this */
    }
  }, PROFILE);
  await page.reload({ waitUntil: "load" });
  await page.waitForTimeout(1600);
  await waitForBoard();
  profile = await readSettingsProfile();
}
check(
  "profile name and color stick from settings seeding",
  profile?.name === PROFILE.name && sameColor(profile?.color, PROFILE.color),
  JSON.stringify(profile)
);

// localIdentity() is the source the send-comment handler stamps onto messages.
const identity = await page
  .evaluate(async () => {
    const model = await import("/js/model.js");
    return typeof model.localIdentity === "function" ? model.localIdentity() : null;
  })
  .catch(() => null);
check(
  "local identity carries the profile name/color and a device id",
  identity?.name === PROFILE.name && sameColor(identity?.color, PROFILE.color) && Boolean(identity?.id),
  JSON.stringify(identity)
);

// ------------------------------------------------------------------ my comment
if ((await page.locator('.mn-tool[data-tool="comment"]').count()) === 1) {
  await page.locator('.mn-tool[data-tool="comment"]').click();
  await page.waitForTimeout(500);
}
let commentId = "";
if ((await page.locator(".mn-card.is-selected").count()) > 0) {
  commentId = (await page.locator(".mn-card.is-selected").first().getAttribute("data-id")) || "";
}
if (!commentId) {
  commentId =
    (await page.evaluate(() => {
      const cards = Array.from(document.querySelectorAll('.mn-card[data-type="comment"]'));
      return cards[cards.length - 1]?.dataset.id || "";
    })) || "";
}
check("the comment tool creates a selected comment card", Boolean(commentId), commentId);

const card = page.locator(`.mn-card[data-id="${commentId}"]`);
let sent = false;
if (commentId) {
  const draft = card.locator('[data-field="comment-draft"]');
  const send = card.locator('[data-action="send-comment"]');
  if ((await draft.count()) === 1 && (await send.count()) === 1) {
    await draft.fill(MY_TEXT);
    await send.click();
    sent = true;
  }
  await page.waitForTimeout(500);
}
const cardText = commentId ? await card.innerText().catch(() => "") : "";
check("the new comment is visible on the card", sent && cardText.includes(MY_TEXT));

async function readStoredMessage(text) {
  return page
    .evaluate(
      async ({ cardId, text }) => {
        const store = await import("/js/store.js");
        const doc = store.state.board;
        const found = doc?.cards?.find((entry) => entry.id === cardId);
        const message = (found?.messages || []).find((entry) => entry.text === text) || null;
        return {
          boardId: doc?.id || "",
          message: message
            ? {
                id: message.id ?? null,
                author: message.author ?? null,
                authorColor: message.authorColor ?? null,
                authorId: message.authorId ?? null,
                text: message.text ?? null,
              }
            : null,
        };
      },
      { cardId: commentId, text }
    )
    .catch(() => ({ boardId: "", message: null }));
}

async function readPersistedMessage(text, boardId) {
  return page
    .evaluate(
      async ({ cardId, boardId, text }) => {
        const store = await import("/js/store.js");
        await store.saveNow();
        let raw = null;
        let source = "bridge";
        try {
          const bridge = await import("/js/bridge.js");
          raw = await bridge.loadBoard(boardId);
        } catch {
          raw = null;
        }
        if (!raw) {
          source = "localStorage";
          raw = localStorage.getItem("ky.board." + boardId);
        }
        if (!raw) return { source, message: null };
        const doc = JSON.parse(raw);
        const found = (doc.cards || []).find((entry) => entry.id === cardId);
        const message = (found?.messages || []).find((entry) => entry.text === text) || null;
        return {
          source,
          message: message
            ? {
                author: message.author ?? null,
                authorColor: message.authorColor ?? null,
                authorId: message.authorId ?? null,
                text: message.text ?? null,
              }
            : null,
        };
      },
      { cardId: commentId, boardId, text }
    )
    .catch(() => ({ source: "error", message: null }));
}

async function readRenderedMessage(text) {
  return page
    .evaluate(
      ({ cardId, text }) => {
        const cardEl = cardId ? document.querySelector(`.mn-card[data-id="${CSS.escape(cardId)}"]`) : null;
        if (!cardEl) return { found: false, reason: "comment card element not found" };
        const matched = Array.from(
          cardEl.querySelectorAll(".mn-msg, .mn-comment-message, [data-message-id]")
        );
        const rows = matched.filter((el) => !matched.some((other) => other !== el && other.contains(el)));
        const row = rows.find((el) => (el.textContent || "").includes(text));
        if (!row) {
          return {
            found: false,
            rowTexts: rows.map((el) => (el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 120)),
          };
        }
        const authorEl = row.querySelector(".mn-comment-author, .mn-msg-author");
        const avatarEl = row.querySelector(".mn-comment-avatar, .mn-avatar");
        return {
          found: true,
          text: (row.textContent || "").trim().replace(/\s+/g, " "),
          authorLabel: authorEl ? authorEl.textContent.trim() : null,
          avatarText: avatarEl ? avatarEl.textContent.trim() : null,
          avatarBg: avatarEl ? getComputedStyle(avatarEl).backgroundColor : null,
          avatarInlineBg: avatarEl
            ? `${avatarEl.style.background || ""} ${avatarEl.style.backgroundColor || ""}`.trim()
            : "",
          rowClass: String(row.className || ""),
          messageId:
            row.getAttribute("data-message-id") || row.getAttribute("data-msg") || row.dataset?.messageId || null,
        };
      },
      { cardId: commentId, text }
    )
    .catch(() => ({ found: false, reason: "evaluate failed" }));
}

const storedMine = await readStoredMessage(MY_TEXT);
check(
  "stored message author is the profile name",
  storedMine.message?.author === PROFILE.name,
  JSON.stringify(storedMine.message)
);
check(
  "stored message authorColor is the profile color",
  sameColor(storedMine.message?.authorColor, PROFILE.color),
  JSON.stringify(storedMine.message)
);
check(
  "stored message authorId is this device's identity id",
  Boolean(identity?.id) && storedMine.message?.authorId === identity.id,
  JSON.stringify({ identity: identity?.id || null, authorId: storedMine.message?.authorId ?? null })
);

const persistedMine = await readPersistedMessage(MY_TEXT, storedMine.boardId);
check(
  "persisted board JSON stores the profile author and color",
  persistedMine.message?.author === PROFILE.name && sameColor(persistedMine.message?.authorColor, PROFILE.color),
  `${persistedMine.source}: ${JSON.stringify(persistedMine.message)}`
);

const mineInfo = await readRenderedMessage(MY_TEXT);
const mineLabel = mineInfo.authorLabel ?? (/(^|\s)You(\s|$)/.test(mineInfo.text || "") ? "You" : null);
check(
  'my comment renders with the label "You"',
  mineInfo.found && mineLabel === "You",
  JSON.stringify(mineInfo).slice(0, 240)
);
check(
  'my comment avatar shows the profile initials "TP" or a filled background',
  mineInfo.found && (mineInfo.avatarText === "TP" || avatarBgVisible(mineInfo)),
  JSON.stringify({ avatarText: mineInfo.avatarText, avatarBg: mineInfo.avatarBg, inline: mineInfo.avatarInlineBg })
);
check(
  "my comment avatar background is the profile color",
  mineInfo.found && (avatarHasColor(mineInfo, PROFILE.color) || mineInfo.avatarBg === "rgb(214, 69, 69)"),
  JSON.stringify({ avatarText: mineInfo.avatarText, avatarBg: mineInfo.avatarBg, inline: mineInfo.avatarInlineBg })
);

// ------------------------------------------------------------- a friend's comment
const seeded = await page
  .evaluate(
    async ({ cardId, friend, text }) => {
      const store = await import("/js/store.js");
      const model = await import("/js/model.js");
      const found = store.state.board?.cards?.find((entry) => entry.id === cardId);
      if (!found) return { ok: false, reason: "comment card not found in store" };
      found.messages = found.messages || [];
      found.messages.push({
        id: model.uid("m"),
        author: friend.author,
        authorColor: friend.authorColor,
        authorId: friend.authorId,
        text,
        ts: Date.now(),
        done: false,
      });
      store.markDirty("board");
      await store.saveNow();
      store.notify("board");
      return { ok: true, count: found.messages.length };
    },
    { cardId: commentId, friend: FRIEND, text: FRIEND_TEXT }
  )
  .catch(() => ({ ok: false, reason: "evaluate failed" }));
check("a friend message can be seeded into the comment card", seeded.ok, JSON.stringify(seeded));
await page.waitForTimeout(700);

const storedFriend = await readStoredMessage(FRIEND_TEXT);
check(
  "friend message keeps its author, color and authorId in the store",
  storedFriend.message?.author === FRIEND.author &&
    sameColor(storedFriend.message?.authorColor, FRIEND.authorColor) &&
    storedFriend.message?.authorId === FRIEND.authorId,
  JSON.stringify(storedFriend.message)
);

const friendInfo = await readRenderedMessage(FRIEND_TEXT);
const friendLabel = friendInfo.authorLabel ?? (friendInfo.text?.includes(FRIEND.author) ? FRIEND.author : null);
check(
  'the friend comment renders their name "Friend Name"',
  friendInfo.found && String(friendLabel || "").includes(FRIEND.author),
  JSON.stringify(friendInfo).slice(0, 240)
);
check(
  "the friend comment does not get the is-mine treatment",
  friendInfo.found &&
    friendLabel !== "You" &&
    !String(friendInfo.rowClass || "").split(/\s+/).includes("is-mine"),
  JSON.stringify({ label: friendLabel, rowClass: friendInfo.rowClass })
);
check(
  'the friend avatar shows "FN" initials or the friend color',
  friendInfo.found &&
    (friendInfo.avatarText === "FN" ||
      avatarHasColor(friendInfo, FRIEND.authorColor) ||
      friendInfo.avatarBg === "rgb(47, 143, 70)"),
  JSON.stringify({
    avatarText: friendInfo.avatarText,
    avatarBg: friendInfo.avatarBg,
    inline: friendInfo.avatarInlineBg,
  })
);

check("no runtime errors", errors.length === 0, errors.join(" | ").slice(0, 200));

await browser.close();
const failed = results.filter((entry) => !entry.ok).length;
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
