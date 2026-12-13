// End-to-end shared-board bootstrap over the cloud relay: page A (one browser profile) creates a
// board and publishes it; page B (a separate profile with no such board) opens the share link and
// downloads it automatically. B then edits while A is "away", and A picks the change up live.
// Later phases cover server revisions (stale-base conflicts), edits made while a card editor is
// open, offline edits that must win over a remote snapshot, presence across boards, presence
// retention after a disconnect, disconnect clearing members, and a relay data reset (epoch
// change: a fresh data file restarts revisions at low numbers).
import { spawn } from "node:child_process";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const url = process.argv[2] || "http://127.0.0.1:1430/";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
const errors = [];

function check(name, condition, detail = "") {
  results.push(Boolean(condition));
  console.log(`${condition ? "PASS" : "FAIL"}  ${name}${detail ? "  ::  " + detail : ""}`);
}

// Board sync is eventually consistent: a card can appear for one snapshot and be replaced by
// the next one. Wait until it is present in two samples 250ms apart before asserting on it.
async function waitForCard(page, cardId, timeout = 25000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const present = await page.evaluate(async (id) => {
      const store = await import("/js/store.js");
      return Boolean(store.state.board?.cards?.some((card) => card.id === id));
    }, cardId);
    if (present) {
      await sleep(250);
      const still = await page.evaluate(async (id) => {
        const store = await import("/js/store.js");
        return Boolean(store.state.board?.cards?.some((card) => card.id === id));
      }, cardId);
      if (still) return true;
    }
    await sleep(100);
  }
  return false;
}

// Point one page at another relay address (or a dead one) the way Settings does. This is the
// only public way to force the SSE stream closed without sending an explicit leave.
async function setRelayUrl(page, value) {
  await page.evaluate((url) => {
    const settings = JSON.parse(localStorage.getItem("ky.settings") || "{}");
    settings.syncUrl = url;
    localStorage.setItem("ky.settings", JSON.stringify(settings));
    window.dispatchEvent(new CustomEvent("mn:settings-changed"));
  }, value);
}

const relayPort = await new Promise((resolve, reject) => {
  const probe = net.createServer();
  probe.once("error", reject);
  probe.listen(0, "127.0.0.1", () => {
    const chosen = probe.address().port;
    probe.close(() => resolve(chosen));
  });
});
const relayBase = `http://127.0.0.1:${relayPort}`;
// Isolated relay data: the default file holds real boards, and auto-downloading them into both
// profiles churns the board list (and can trigger board-delete propagation) mid-test.
let relayDataFile = path.join(os.tmpdir(), `khaoyu-relay-sync-${Date.now()}.json`);
let relay = null;
let relayLog = "";

function spawnRelay(dataFile) {
  relay = spawn(process.execPath, [path.join(root, "cloud", "relay.mjs")], {
    cwd: root,
    env: { ...process.env, PORT: String(relayPort), RELAY_DATA_FILE: dataFile },
    stdio: ["ignore", "pipe", "pipe"],
  });
  relay.stdout.on("data", (chunk) => (relayLog += chunk.toString()));
  relay.stderr.on("data", (chunk) => (relayLog += chunk.toString()));
  return relay;
}
spawnRelay(relayDataFile);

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

// Restart helpers for the data-reset scenario: stop the relay, wait for its port to free, then
// start it again on the same port with a fresh data file (a new relay epoch, revisions from 1).
async function waitForPortFree(port, timeout = 5000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const free = await new Promise((resolve) => {
      const probeSocket = net.createServer();
      probeSocket.once("error", () => resolve(false));
      probeSocket.listen(port, "127.0.0.1", () => probeSocket.close(() => resolve(true)));
    });
    if (free) return true;
    if (Date.now() >= deadline) return false;
    await sleep(100);
  }
}

async function stopRelay() {
  if (!relay || relay.exitCode !== null || relay.signalCode !== null) return;
  const exited = new Promise((resolve) => relay.once("exit", resolve));
  relay.kill();
  await Promise.race([exited, sleep(3000)]);
  if (relay.exitCode === null && relay.signalCode === null) {
    relay.kill("SIGKILL");
    await Promise.race([exited, sleep(1000)]);
  }
}

async function restartRelayWithFreshData() {
  const freshDataFile = path.join(os.tmpdir(), `khaoyu-relay-sync-reset-${Date.now()}.json`);
  await stopRelay();
  // Restarting on the same port after it frees keeps both pages pointed at the same address;
  // waitForRelay below fails loudly with the relay log if the port never frees.
  await waitForPortFree(relayPort);
  relayLog = "";
  relayDataFile = freshDataFile;
  spawnRelay(freshDataFile);
  await waitForRelay();
  return freshDataFile;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function relayRequest(pathname, options = {}) {
  const response = await fetch(`${relayBase}${pathname}`, options);
  let body = null;
  try {
    body = await response.json();
  } catch {}
  return { status: response.status, body };
}

// Poll the relay snapshot until it matches; returns null on timeout so one broken scenario does
// not abort the ones after it.
async function waitForRelayBoard(boardId, predicate, label, timeout = 15000) {
  const deadline = Date.now() + timeout;
  let last = null;
  while (Date.now() < deadline) {
    last = await relayRequest(`/board/${encodeURIComponent(boardId)}`);
    if (last.status === 200 && predicate(last.body)) return last.body;
    await sleep(250);
  }
  console.log(`WAIT  ${label} timed out  ::  ${JSON.stringify(last)}`);
  return null;
}

// Shared board revisions are persisted per board in localStorage "ky.boardRevs".
function boardRevOf(page, boardId) {
  return page.evaluate((id) => {
    try {
      const parsed = JSON.parse(localStorage.getItem("ky.boardRevs") || "{}");
      return Number(parsed?.[id]) || 0;
    } catch {
      return 0;
    }
  }, boardId);
}

async function waitForRevAbove(page, boardId, min, timeout = 20000) {
  try {
    await page.waitForFunction(
      ({ id, floor }) => {
        try {
          const parsed = JSON.parse(localStorage.getItem("ky.boardRevs") || "{}");
          return (Number(parsed?.[id]) || 0) > floor;
        } catch {
          return false;
        }
      },
      { id: boardId, floor: min },
      { timeout }
    );
    return true;
  } catch {
    return false;
  }
}

const browser = await chromium.launch();
try {
  await waitForRelay();

  const contextA = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await contextA.addInitScript((relayUrl) => {
    try {
      localStorage.setItem("ky.settings", JSON.stringify({ syncUrl: relayUrl }));
    } catch {}
  }, relayBase);
  const pageA = await contextA.newPage();
  pageA.on("pageerror", (error) => errors.push("A pageerror: " + error.message));
  await pageA.goto(url, { waitUntil: "load" });
  await pageA.waitForTimeout(1600);
  await pageA.waitForFunction(async () => Boolean((await import("/js/store.js")).state.board), null, {
    timeout: 10000,
  });

  const boardId = await pageA.evaluate(async () => {
    const store = await import("/js/store.js");
    const actions = await import("/js/actions.js");
    const doc = await store.createBoard("Shared Board");
    const note = actions.addCardAtCenter("note");
    note.text = "From A offline";
    store.markDirty("board");
    await store.saveNow();
    return doc.id;
  });
  check("page A created and published a board", Boolean(boardId), String(boardId));
  await pageA.waitForTimeout(2500);

  const contextB = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await contextB.addInitScript((relayUrl) => {
    try {
      localStorage.setItem("ky.settings", JSON.stringify({ syncUrl: relayUrl }));
    } catch {}
  }, relayBase);
  const pageB = await contextB.newPage();
  pageB.on("pageerror", (error) => errors.push("B pageerror: " + error.message));
  await pageB.goto(`${url}?board=${boardId}`, { waitUntil: "load" });
  await pageB.waitForTimeout(1600);
  await pageB.waitForFunction(
    async (id) => (await import("/js/store.js")).state.board?.id === id,
    boardId,
    { timeout: 15000 }
  );
  const fetched = await pageB.evaluate(async () => {
    const store = await import("/js/store.js");
    return {
      title: store.state.board.title,
      texts: store.state.board.cards.map((card) => card.text || "").filter(Boolean),
    };
  });
  check(
    "page B downloaded the shared board from the relay",
    fetched.title === "Shared Board" && fetched.texts.some((text) => text.includes("From A offline")),
    JSON.stringify(fetched)
  );

  await pageB.evaluate(async () => {
    const store = await import("/js/store.js");
    store.state.board.title = "Edited by B";
    store.markDirty("board");
    await store.saveNow();
  });
  await pageA.waitForFunction(
    async () => (await import("/js/store.js")).state.board?.title === "Edited by B",
    null,
    { timeout: 10000 }
  );
  check("page A receives B's edit without a reload", true);

  // ------------------------------------------------- revision conflict (stale base)
  // Two profile identities publish one board: A first, then B with baseRev 0 because B never saw
  // v1. The relay must answer 409 with the current rev, and B's retry at that rev must win.
  const revBoardId = `rev-board-${Date.now().toString(36)}`;
  const revPost = (tab, body) =>
    relayRequest("/board", {
      method: "POST",
      headers: { "content-type": "application/json", "x-khaoyu-tab": tab },
      body: JSON.stringify({ tab, boardId: revBoardId, ...body }),
    });
  const revV1 = {
    id: revBoardId,
    title: "Revision board",
    updatedAt: 1000,
    cards: [{ id: "rev-card", type: "note", text: "v1 from A", x: 20, y: 20, z: 1 }],
  };
  const revV2 = {
    ...revV1,
    updatedAt: 2000,
    cards: [{ ...revV1.cards[0], text: "v2 from B" }],
  };
  const firstPublish = await revPost("profile-a", { baseRev: 0, updatedAt: 1000, data: revV1 });
  check(
    "profile A publishes board content v1 and gets a server rev",
    firstPublish.status === 200 && Number(firstPublish.body?.rev) > 0,
    JSON.stringify(firstPublish.body)
  );
  const firstRev = Number(firstPublish.body?.rev) || 0;
  const stalePublish = await revPost("profile-b", { baseRev: 0, updatedAt: 2000, data: revV2 });
  check(
    "profile B publishing from a stale baseRev 0 gets 409 with the current rev",
    stalePublish.status === 409 && Number(stalePublish.body?.rev) === firstRev,
    JSON.stringify(stalePublish.body)
  );
  const afterStale = await relayRequest(`/board/${encodeURIComponent(revBoardId)}`);
  check(
    "the rejected publish did not overwrite the relay snapshot",
    afterStale.status === 200 && afterStale.body?.data?.cards?.[0]?.text === "v1 from A",
    JSON.stringify(afterStale.body?.data?.cards?.[0]?.text)
  );
  const retryPublish = await revPost("profile-b", {
    baseRev: firstRev,
    updatedAt: 3000,
    data: { ...revV2, updatedAt: 3000 },
  });
  check(
    "profile B republishing at the current rev is accepted",
    retryPublish.status === 200 && Number(retryPublish.body?.rev) > firstRev,
    JSON.stringify(retryPublish.body)
  );
  const mergedRev = await waitForRelayBoard(
    revBoardId,
    (snapshot) => snapshot.data?.cards?.[0]?.text === "v2 from B" && Number(snapshot.rev) > firstRev,
    "B's merged board"
  );
  check(
    "GET /board/:id shows B's content at a higher rev",
    Boolean(mergedRev) && Number(mergedRev.rev) > firstRev,
    JSON.stringify({ rev: mergedRev?.rev })
  );

  // ------------------------------------------- no lost local edit while editing
  const editTargetId = await pageA.evaluate(async () => {
    const store = await import("/js/store.js");
    const actions = await import("/js/actions.js");
    const card = actions.addCardAtCenter("note");
    card.text = "Scenario edit target";
    store.markDirty("board");
    await store.saveNow();
    return card.id;
  });
  if (!(await waitForCard(pageB, editTargetId))) {
    throw new Error("card " + editTargetId + " did not stay on page B");
  }

  // B starts editing a card (same shape interact.js sets while a text editor is open).
  await pageB.evaluate(async (id) => {
    const store = await import("/js/store.js");
    const card = store.state.board?.cards?.find((entry) => entry.id === id);
    if (!card) {
      throw new Error(
        "B lost card " +
          id +
          "; board=" +
          store.state.board?.id +
          " title=" +
          store.state.board?.title +
          " cards=" +
          JSON.stringify((store.state.board?.cards || []).map((entry) => entry.id)) +
          " revs=" +
          localStorage.getItem("ky.boardRevs")
      );
    }
    card.text = "B local edit";
    store.state.editing = { id, el: document.createElement("div") };
    store.markDirty("board");
  }, editTargetId);

  // A publishes an unrelated card change while B keeps editing.
  const revBeforeUnrelated = await boardRevOf(pageA, boardId);
  const unrelatedCardId = await pageA.evaluate(async () => {
    const store = await import("/js/store.js");
    const actions = await import("/js/actions.js");
    const card = actions.addCardAtCenter("note");
    card.text = "A unrelated change";
    store.markDirty("board");
    await store.saveNow();
    return card.id;
  });
  // Best effort: give A's throttled publish (250ms) time to land on the relay.
  await waitForRevAbove(pageA, boardId, revBeforeUnrelated, 10000);

  // Poll for a window instead of a single read, so a late overwrite cannot slip through.
  let editSurvived = true;
  const surviveDeadline = Date.now() + 6000;
  while (Date.now() < surviveDeadline) {
    const text = await pageB.evaluate(async (id) => {
      const store = await import("/js/store.js");
      return store.state.board?.cards?.find((card) => card.id === id)?.text || "";
    }, editTargetId);
    if (text !== "B local edit") {
      editSurvived = false;
      break;
    }
    await sleep(300);
  }
  check("B's edited card text survives A's unrelated publish", editSurvived, editTargetId);

  await pageB.evaluate(async () => {
    const store = await import("/js/store.js");
    store.state.editing = null;
    store.markDirty("board");
    await store.saveNow();
  });
  let editReachedA = false;
  try {
    await pageA.waitForFunction(
      async (id) => {
        const store = await import("/js/store.js");
        return store.state.board?.cards?.some((card) => card.id === id && card.text === "B local edit");
      },
      editTargetId,
      { timeout: 25000 }
    );
    editReachedA = true;
  } catch {}
  check("B's edited card is eventually published to A", editReachedA, editTargetId);

  const unrelatedStillOnA = await pageA.evaluate(async (id) => {
    const store = await import("/js/store.js");
    return Boolean(store.state.board?.cards?.some((card) => card.id === id));
  }, unrelatedCardId);
  check("A keeps its unrelated card after merging B's edit", unrelatedStillOnA, unrelatedCardId);

  // ------------------------------------- offline edits win over a remote snapshot
  const offlineTargetId = await pageA.evaluate(async () => {
    const store = await import("/js/store.js");
    const actions = await import("/js/actions.js");
    const card = actions.addCardAtCenter("note");
    card.text = "Offline target";
    store.markDirty("board");
    await store.saveNow();
    return card.id;
  });
  if (!(await waitForCard(pageB, offlineTargetId))) {
    throw new Error("offline target " + offlineTargetId + " did not stay on page B");
  }

  // Cut only the relay by pointing B at a dead address: the app keeps saving locally and the
  // SSE stream really closes (an open stream is not affected by request routing).
  await pageB.evaluate(() => {
    window.__relayReconnected = false;
    const mark = (event) => {
      if (event.detail?.connected) window.__relayReconnected = true;
    };
    window.addEventListener("mn:relay-status", mark);
    window.addEventListener("mn:presence-status", mark);
  });
  await setRelayUrl(pageB, "http://127.0.0.1:9");
  await pageB.evaluate(async (id) => {
    const store = await import("/js/store.js");
    const card = store.state.board?.cards?.find((entry) => entry.id === id);
    if (!card) throw new Error("offline edit target missing; board=" + store.state.board?.id);
    card.text = "B offline edit";
    store.markDirty("board");
    await store.saveNow();
  }, offlineTargetId);

  // A publishes a newer snapshot while B cannot hear the relay at all.
  const revBeforeRemote = await boardRevOf(pageA, boardId);
  await pageA.evaluate(async (id) => {
    const store = await import("/js/store.js");
    const card = store.state.board.cards.find((entry) => entry.id === id);
    if (card) card.text = "A remote change";
    store.markDirty("board");
    await store.saveNow();
  }, offlineTargetId);
  const remotePublished = await waitForRevAbove(pageA, boardId, revBeforeRemote);
  check("A published a remote snapshot while B was cut off from the relay", remotePublished);

  await setRelayUrl(pageB, relayBase);
  let relayBack = false;
  try {
    await pageB.waitForFunction(() => window.__relayReconnected === true, null, { timeout: 20000 });
    relayBack = true;
  } catch {}
  check("B reconnected its relay stream", relayBack);

  // Again poll a window: the reconnect snapshot must never replace B's unsynced edit.
  let offlineEditKept = true;
  const offlineDeadline = Date.now() + 8000;
  while (Date.now() < offlineDeadline) {
    const text = await pageB.evaluate(async (id) => {
      const store = await import("/js/store.js");
      return store.state.board?.cards?.find((card) => card.id === id)?.text || "";
    }, offlineTargetId);
    if (text !== "B offline edit") {
      offlineEditKept = false;
      break;
    }
    await sleep(300);
  }
  check(
    "B keeps its offline edit instead of taking A's remote snapshot",
    offlineEditKept,
    offlineTargetId
  );

  await pageB.evaluate(async () => {
    const store = await import("/js/store.js");
    store.markDirty("board");
    await store.saveNow();
  });
  let offlineReachedA = false;
  try {
    await pageA.waitForFunction(
      async (id) => {
        const store = await import("/js/store.js");
        return store.state.board?.cards?.some((card) => card.id === id && card.text === "B offline edit");
      },
      offlineTargetId,
      { timeout: 25000 }
    );
    offlineReachedA = true;
  } catch {}
  check("A eventually receives B's offline edit", offlineReachedA, offlineTargetId);

  // ------------------------------------------------- presence across boards
  await pageA.waitForFunction(
    () => Boolean(document.querySelector(".mn-presence-member.is-self")?.dataset.memberId),
    null,
    { timeout: 10000 }
  );
  await pageB.waitForFunction(
    () => Boolean(document.querySelector(".mn-presence-member.is-self")?.dataset.memberId),
    null,
    { timeout: 10000 }
  );
  const aTab = await pageA.evaluate(
    () => document.querySelector(".mn-presence-member.is-self")?.dataset.memberId || ""
  );
  const bTab = await pageB.evaluate(
    () => document.querySelector(".mn-presence-member.is-self")?.dataset.memberId || ""
  );
  const otherBoardId = await pageB.evaluate(async () => {
    const store = await import("/js/store.js");
    const doc = await store.createBoard("Presence other board");
    return doc.id;
  });
  check("page B switched to another board", Boolean(otherBoardId), String(otherBoardId));
  // Cursor coordinates are what register a member on the relay, so both profiles move once.
  await pageA.mouse.move(320, 280);
  await pageB.mouse.move(420, 360);

  let aSeesB = false;
  try {
    await pageA.waitForFunction(
      (tab) =>
        Boolean(document.querySelector(`.mn-presence-member[data-member-id="${tab}"]:not(.is-self)`)),
      bTab,
      { timeout: 25000 }
    );
    aSeesB = true;
  } catch {}
  check("A lists B as a member while they view different boards", aSeesB, bTab);

  let bSeesA = false;
  try {
    await pageB.waitForFunction(
      (tab) =>
        Boolean(document.querySelector(`.mn-presence-member[data-member-id="${tab}"]:not(.is-self)`)),
      aTab,
      { timeout: 25000 }
    );
    bSeesA = true;
  } catch {}
  check("B lists A as a member while they view different boards", bSeesA, aTab);

  let crossBoardCursorHidden = false;
  if (aSeesB) {
    try {
      await pageA.waitForFunction(
        (tab) => {
          const cursor = document.querySelector(`.mn-remote-cursor[data-tab="${tab}"]`);
          return Boolean(cursor) && cursor.hidden === true;
        },
        bTab,
        { timeout: 15000 }
      );
      crossBoardCursorHidden = true;
    } catch {}
  }
  check("B's cursor is hidden on A while they view different boards", crossBoardCursorHidden, bTab);

  // ------------------------------------------- presence retention on disconnect
  // Cut B's relay stream without closing B: a clean page close sends an explicit leave (and
  // should remove the member), so point B at a dead relay instead. The friend must stay listed
  // for the grace window instead of vanishing at once.
  await setRelayUrl(pageB, "http://127.0.0.1:9");
  let retained = true;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await pageA.waitForTimeout(2000);
    const present = await pageA.evaluate(
      (tab) =>
        Boolean(document.querySelector(`.mn-presence-member[data-member-id="${tab}"]:not(.is-self)`)),
      bTab
    );
    if (!present) {
      retained = false;
      break;
    }
  }
  await setRelayUrl(pageB, relayBase);
  check(
    "A keeps showing B within the presence grace window after B's relay stream drops",
    retained,
    bTab
  );

  // ------------------------------------------- disconnect clears members
  // The retention check above covers the friend's stream dropping (A keeps showing B). This is
  // the other direction: A itself disconnects by clearing its relay address, so A must drop its
  // cached member list instead of showing friends it can no longer hear. A's syncUrl is restored
  // afterwards so later phases keep using the relay.
  let aListsBBeforeDisconnect = false;
  try {
    await pageA.waitForFunction(
      (tab) =>
        Boolean(document.querySelector(`.mn-presence-member[data-member-id="${tab}"]:not(.is-self)`)),
      bTab,
      { timeout: 10000 }
    );
    aListsBBeforeDisconnect = true;
  } catch {}
  await setRelayUrl(pageA, "");
  let aClearedBOnDisconnect = false;
  try {
    await pageA.waitForFunction(
      (tab) =>
        !document.querySelector(`.mn-presence-member[data-member-id="${tab}"]:not(.is-self)`),
      bTab,
      { timeout: 3000 }
    );
    aClearedBOnDisconnect = true;
  } catch {}
  check(
    "clearing A's relay address removes B from A's member list within 3s",
    aListsBBeforeDisconnect && aClearedBOnDisconnect,
    `before=${aListsBBeforeDisconnect} tab=${bTab}`
  );
  await setRelayUrl(pageA, relayBase);

  // ------------------------------------------- relay data reset (epoch change)
  // Kill the relay and restart it on the same port with a fresh data file: revisions restart at
  // low numbers while both pages still cache the old relay's high revisions in ky.boardRevs.
  // Only an epoch-aware reset of those caches lets B accept A's next edit. This runs after the
  // shared board has been published many times above, so B's cached rev is well above anything
  // the fresh relay assigns to its first reconnect publishes.
  await pageB
    .evaluate(async (id) => {
      const store = await import("/js/store.js");
      await store.openBoard(id);
    }, boardId)
    .catch(() => {});
  let bBackOnSharedBoard = false;
  try {
    await pageB.waitForFunction(
      async (id) => (await import("/js/store.js")).state.board?.id === id,
      boardId,
      { timeout: 10000 }
    );
    bBackOnSharedBoard = true;
  } catch {}
  const bRevBeforeReset = await boardRevOf(pageB, boardId);
  await restartRelayWithFreshData();
  await setRelayUrl(pageA, relayBase);
  await setRelayUrl(pageB, relayBase);
  // Best effort: wait until the fresh relay holds a snapshot again (a reconnect publish), so
  // both pages have re-established their streams before the decisive edit.
  await waitForRelayBoard(boardId, () => true, "shared board on the fresh relay", 10000);
  const resetCardText = `After relay reset ${Date.now()}`;
  const resetCardId = await pageA.evaluate(async (text) => {
    const store = await import("/js/store.js");
    const actions = await import("/js/actions.js");
    const card = actions.addCardAtCenter("note");
    card.text = text;
    store.markDirty("board");
    await store.saveNow();
    return card.id;
  }, resetCardText);
  let bSawResetEdit = false;
  try {
    await pageB.waitForFunction(
      async ({ id, text }) => {
        const store = await import("/js/store.js");
        return store.state.board?.cards?.some((card) => card.id === id && card.text === text);
      },
      { id: resetCardId, text: resetCardText },
      { timeout: 10000 }
    );
    bSawResetEdit = true;
  } catch {}
  const bRevAfterReset = await boardRevOf(pageB, boardId);
  check(
    "page B sees A's edit after the relay restarts with fresh data despite cached high revisions",
    bBackOnSharedBoard && bSawResetEdit,
    `revBeforeReset=${bRevBeforeReset} revAfter=${bRevAfterReset} card=${resetCardId}`
  );

  // Third phase: a fresh profile opens the plain preview URL (no ?board= param) and receives a
  // DOM deep-link event for A's board; presence must download it from the relay and open it.
  const contextC = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await contextC.addInitScript((relayUrl) => {
    try {
      localStorage.setItem("ky.settings", JSON.stringify({ syncUrl: relayUrl }));
    } catch {}
  }, relayBase);
  const pageC = await contextC.newPage();
  pageC.on("pageerror", (error) => errors.push("C pageerror: " + error.message));
  await pageC.goto(url, { waitUntil: "load" });
  await pageC.waitForTimeout(1600);
  await pageC.waitForFunction(async () => Boolean((await import("/js/store.js")).state.board), null, {
    timeout: 10000,
  });
  await pageC.evaluate((boardId) => {
    window.dispatchEvent(new CustomEvent("mn:deep-link", { detail: { boardId } }));
  }, boardId);
  // B's edit is the latest relay snapshot by now, so the downloaded title may be either
  // "Shared Board" (pre-edit snapshot) or "Edited by B"; the id match proves the right board.
  let deepLinkOk = false;
  try {
    await pageC.waitForFunction(
      async (id) => {
        const board = (await import("/js/store.js")).state.board;
        return board?.id === id && (board.title === "Shared Board" || board.title === "Edited by B");
      },
      boardId,
      { timeout: 12000 }
    );
    deepLinkOk = true;
  } catch {
    deepLinkOk = false;
  }
  const deepLinked = await pageC
    .evaluate(async () => {
      const store = await import("/js/store.js");
      return {
        id: store.state.board?.id || "",
        title: store.state.board?.title || "",
        texts: (store.state.board?.cards || []).map((card) => card.text || "").filter(Boolean),
      };
    })
    .catch(() => ({ id: "", title: "", texts: [] }));
  check(
    "page C downloads and opens A's board from a DOM deep-link event without a URL param",
    deepLinkOk && deepLinked.id === boardId,
    JSON.stringify(deepLinked)
  );
  check(
    "page C has the board card text from A",
    deepLinked.texts.some((text) => text.includes("From A offline")),
    JSON.stringify(deepLinked.texts)
  );
  await contextC.close().catch(() => {});

  // Fourth phase: a fresh profile with NO relay URL configured receives the DOM deep-link
  // event first. With no syncUrl the board cannot be downloaded yet, so D must stay on its
  // own board; once syncUrl is set and settings change, the retry after Join downloads and
  // opens A's board.
  const contextD = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const pageD = await contextD.newPage();
  pageD.on("pageerror", (error) => errors.push("D pageerror: " + error.message));
  await pageD.goto(url, { waitUntil: "load" });
  await pageD.waitForTimeout(1600);
  await pageD.waitForFunction(async () => Boolean((await import("/js/store.js")).state.board), null, {
    timeout: 10000,
  });
  const ownBoardId = await pageD.evaluate(async () => (await import("/js/store.js")).state.board?.id || "");
  await pageD.evaluate((id) => {
    window.dispatchEvent(new CustomEvent("mn:deep-link", { detail: { boardId: id } }));
  }, boardId);
  await pageD.waitForTimeout(1500);
  const stillOwnBoardId = await pageD.evaluate(
    async () => (await import("/js/store.js")).state.board?.id || ""
  );
  check(
    "page D does not download A's board before a relay URL is set",
    Boolean(ownBoardId) && stillOwnBoardId === ownBoardId && stillOwnBoardId !== boardId,
    `own=${ownBoardId} current=${stillOwnBoardId}`
  );

  await pageD.evaluate((relayUrl) => {
    let settings = {};
    try {
      settings = JSON.parse(localStorage.getItem("ky.settings") || "{}") || {};
    } catch {}
    settings.syncUrl = relayUrl;
    localStorage.setItem("ky.settings", JSON.stringify(settings));
    window.dispatchEvent(new CustomEvent("mn:settings-changed"));
  }, relayBase);

  let downloadedAfterJoin = false;
  try {
    await pageD.waitForFunction(
      async (id) => (await import("/js/store.js")).state.board?.id === id,
      boardId,
      { timeout: 25000 }
    );
    downloadedAfterJoin = true;
  } catch {
    downloadedAfterJoin = false;
  }
  const afterJoin = await pageD
    .evaluate(async (id) => {
      const store = await import("/js/store.js");
      return {
        id: store.state.board?.id || "",
        inBoards: (store.state.boards || []).some((board) => board.id === id),
      };
    }, boardId)
    .catch(() => ({ id: "", inBoards: false }));
  check(
    "page D downloads and opens A's board on retry after syncUrl is set",
    downloadedAfterJoin && afterJoin.id === boardId,
    JSON.stringify(afterJoin)
  );
  check("page D lists A's board in state.boards", afterJoin.inBoards, JSON.stringify(afterJoin));
  await contextD.close().catch(() => {});
} catch (error) {
  check(`relay sync flow completed (${error.stack || error.message})`, false);
  console.log(
    "relay exit=" +
      relay.exitCode +
      " signal=" +
      relay.signalCode +
      " log tail:\n" +
      relayLog.split("\n").slice(-15).join("\n")
  );
} finally {
  await browser.close();
  relay.kill();
  await new Promise((resolve) => setTimeout(resolve, 300));
}

check("no runtime errors", errors.length === 0, errors.join(" | ").slice(0, 200));
console.log(`\n${results.filter(Boolean).length}/${results.length} checks passed`);
process.exit(results.every(Boolean) ? 0 : 1);
