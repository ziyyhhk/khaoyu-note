// End-to-end shared-board bootstrap over the cloud relay: page A (one browser profile) creates a
// board and publishes it; page B (a separate profile with no such board) opens the share link and
// downloads it automatically. B then edits while A is "away", and A picks the change up live.
import { spawn } from "node:child_process";
import net from "node:net";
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

const relayPort = await new Promise((resolve, reject) => {
  const probe = net.createServer();
  probe.once("error", reject);
  probe.listen(0, "127.0.0.1", () => {
    const chosen = probe.address().port;
    probe.close(() => resolve(chosen));
  });
});
const relayBase = `http://127.0.0.1:${relayPort}`;
const relay = spawn(process.execPath, [path.join(root, "cloud", "relay.mjs")], {
  cwd: root,
  env: { ...process.env, PORT: String(relayPort) },
  stdio: ["ignore", "pipe", "pipe"],
});
let relayLog = "";
relay.stdout.on("data", (chunk) => (relayLog += chunk.toString()));
relay.stderr.on("data", (chunk) => (relayLog += chunk.toString()));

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
  check(`relay sync flow completed (${error.message})`, false);
} finally {
  await browser.close();
  relay.kill();
  await new Promise((resolve) => setTimeout(resolve, 300));
}

check("no runtime errors", errors.length === 0, errors.join(" | ").slice(0, 200));
console.log(`\n${results.filter(Boolean).length}/${results.length} checks passed`);
process.exit(results.every(Boolean) ? 0 : 1);
