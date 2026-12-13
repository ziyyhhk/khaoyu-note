// Focused latency suite for live board sync and remote cursors over the standalone relay.
// Self-contained: it starts tools/serve.mjs and cloud/relay.mjs on free ports, opens two windows
// on the same shared board, and measures how long an action in one window takes to reach the
// other window's DOM. Budgets: cursor roundtrip p95 < 300ms, card placement < 1200ms, typing
// while the editor stays open < 1500ms.
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];

function check(name, condition, detail = "") {
  results.push(Boolean(condition));
  console.log(`${condition ? "PASS" : "FAIL"}  ${name}${detail ? "  ::  " + detail : ""}`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Nearest-rank percentile: with 10 samples p95 is the slowest one, so the budget is strict.
function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  if (!sorted.length) return 0;
  const rank = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, Math.min(sorted.length - 1, rank))];
}

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const chosen = probe.address().port;
      probe.close(() => resolve(chosen));
    });
  });
}

async function waitForHttp(target, attempts = 80) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const response = await fetch(target);
      if (response.ok) return;
    } catch {}
    await sleep(150);
  }
  throw new Error(`no response from ${target}`);
}

const webPort = await freePort();
const relayPort = await freePort();
const url = `http://127.0.0.1:${webPort}/`;
const relayBase = `http://127.0.0.1:${relayPort}`;
const relayDataFile = path.join(
  os.tmpdir(),
  `khaoyu-sync-latency-${process.pid}-${Date.now()}.json`
);

const web = spawn(process.execPath, [path.join(root, "tools", "serve.mjs"), String(webPort)], {
  cwd: root,
  stdio: ["ignore", "pipe", "pipe"],
});
const relay = spawn(process.execPath, [path.join(root, "cloud", "relay.mjs")], {
  cwd: root,
  env: { ...process.env, PORT: String(relayPort), RELAY_DATA_FILE: relayDataFile },
  stdio: ["ignore", "pipe", "pipe"],
});
let webLog = "";
let relayLog = "";
web.stdout.on("data", (chunk) => (webLog += chunk.toString()));
web.stderr.on("data", (chunk) => (webLog += chunk.toString()));
relay.stdout.on("data", (chunk) => (relayLog += chunk.toString()));
relay.stderr.on("data", (chunk) => (relayLog += chunk.toString()));

let browser;
try {
  try {
    await waitForHttp(url);
    await waitForHttp(`${relayBase}/health`);
  } catch (error) {
    throw new Error(`${error.message}\nweb:\n${webLog}\nrelay:\n${relayLog}`);
  }

  browser = await chromium.launch();
  const syncInit = (relayUrl) => {
    try {
      const settings = JSON.parse(localStorage.getItem("ky.settings") || "{}") || {};
      settings.syncUrl = relayUrl;
      localStorage.setItem("ky.settings", JSON.stringify(settings));
    } catch {}
  };
  const contextA = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await contextA.addInitScript(syncInit, relayBase);
  const pageA = await contextA.newPage();
  await pageA.goto(url, { waitUntil: "load" });
  await pageA.waitForTimeout(1600);
  await pageA.waitForFunction(async () => Boolean((await import("/js/store.js")).state.board), null, {
    timeout: 10000,
  });
  const boardId = await pageA.evaluate(async () => {
    const store = await import("/js/store.js");
    const doc = await store.createBoard("Latency Board");
    return doc.id;
  });
  // Wait until the relay holds the board before opening it in the second window.
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      if ((await fetch(`${relayBase}/board/${encodeURIComponent(boardId)}`)).ok) break;
    } catch {}
    await sleep(100);
  }
  const contextB = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await contextB.addInitScript(syncInit, relayBase);
  const pageB = await contextB.newPage();
  await pageB.goto(`${url}?board=${encodeURIComponent(boardId)}`, { waitUntil: "load" });
  await pageB.waitForTimeout(1600);
  await pageB.waitForFunction(
    async (id) => (await import("/js/store.js")).state.board?.id === id,
    boardId,
    { timeout: 15000 }
  );
  await sleep(1000);

  // 1. Cursor roundtrip: B posts a presence payload straight to the relay; A stamps
  // performance.now() when the matching remote cursor reaches the expected transform.
  const probeTab = `latency-probe-${Date.now()}`;
  const probeName = `Latency ${Date.now()}`;
  async function measureCursorRoundtrip(index) {
    const x = 220 + index * 7;
    const y = 160 + index * 5;
    const expected = await pageA.evaluate(
      async ({ x, y }) => {
        const { state } = await import("/js/store.js");
        const zoom = state.view.zoom || 1;
        return { x: state.view.x + x * zoom, y: state.view.y + y * zoom };
      },
      { x, y }
    );
    const pending = pageA.evaluate(
      ({ name, expected }) =>
        new Promise((resolve) => {
          const startedAt = performance.now();
          let settled = false;
          const layer = document.querySelector(".mn-presence-layer") || document.body;
          const translateOf = (value) => {
            const match = /translate\(([-\d.e]+)px,\s*([-\d.e]+)px\)/.exec(String(value || ""));
            return match ? { x: Number(match[1]), y: Number(match[2]) } : null;
          };
          const finish = (doneAt) => {
            if (settled) return;
            settled = true;
            observer.disconnect();
            clearTimeout(timer);
            resolve({ startedAt, doneAt });
          };
          const probeNow = () => {
            const el = [...document.querySelectorAll(".mn-remote-cursor")].find(
              (node) =>
                (node.querySelector(".mn-remote-cursor-name")?.textContent || "").trim() === name
            );
            const actual = translateOf(el?.style.transform);
            if (
              el &&
              !el.hidden &&
              actual &&
              Math.abs(actual.x - expected.x) < 0.75 &&
              Math.abs(actual.y - expected.y) < 0.75
            ) {
              finish(performance.now());
            }
          };
          const observer = new MutationObserver(probeNow);
          observer.observe(layer, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ["style", "hidden"],
          });
          const timer = setTimeout(() => finish(0), 3000);
          probeNow();
        }),
      { name: probeName, expected }
    );
    await pageB.evaluate(
      async ({ relayUrl, payload }) => {
        const response = await fetch(`${relayUrl}/presence`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-khaoyu-tab": payload.tab },
          body: JSON.stringify(payload),
        });
        if (!response.ok) throw new Error(`presence POST failed: ${response.status}`);
      },
      {
        relayUrl: relayBase,
        payload: { tab: probeTab, boardId, name: probeName, color: "#D64545", x, y },
      }
    );
    const { startedAt, doneAt } = await pending;
    if (!doneAt) throw new Error("cursor did not arrive");
    return doneAt - startedAt;
  }

  const cursorSamples = [];
  let cursorTimeouts = 0;
  for (let index = 0; index < 10; index += 1) {
    try {
      cursorSamples.push(await measureCursorRoundtrip(index));
    } catch {
      cursorTimeouts += 1;
      cursorSamples.push(3000); // the per-sample wait timeout, so p95 fails loudly
    }
  }
  const cursorP95 = percentile(cursorSamples, 95);
  const cursorMedian = percentile(cursorSamples, 50);
  check(
    "cursor roundtrip p95 under 300ms",
    cursorP95 < 300 && cursorTimeouts === 0,
    `p95=${cursorP95.toFixed(1)}ms median=${cursorMedian.toFixed(1)}ms max=${Math.max(
      ...cursorSamples
    ).toFixed(1)}ms timeouts=${cursorTimeouts}`
  );

  // 2. Board publish latency: from B's card creation (DOM mutation on B) to A's DOM containing
  // the new card. Both pages run on this machine, so Date.now() is one clock for both stamps.
  await pageB.evaluate(() => {
    window.__cardCreatedAt = 0;
    const before = document.querySelectorAll(".mn-card").length;
    const observer = new MutationObserver(() => {
      if (window.__cardCreatedAt) return;
      if (document.querySelectorAll(".mn-card").length > before) {
        window.__cardCreatedAt = Date.now();
        observer.disconnect();
      }
    });
    observer.observe(document.getElementById("cards"), { childList: true, subtree: true });
  });
  const boardPending = pageA.evaluate(
    () =>
      new Promise((resolve) => {
        const before = document.querySelectorAll(".mn-card").length;
        const cards = document.getElementById("cards");
        let settled = false;
        const finish = (doneAt) => {
          if (settled) return;
          settled = true;
          observer.disconnect();
          clearTimeout(timer);
          resolve(doneAt);
        };
        const observer = new MutationObserver(() => {
          if (document.querySelectorAll(".mn-card").length > before) finish(Date.now());
        });
        observer.observe(cards, { childList: true, subtree: true });
        const timer = setTimeout(() => finish(0), 3000);
      })
  );
  await pageB.locator('.mn-tool[data-tool="note"]').click();
  const boardDoneAt = await boardPending;
  const createdAt = await pageB.evaluate(() => window.__cardCreatedAt);
  const boardMs = boardDoneAt && createdAt ? boardDoneAt - createdAt : 0;
  check(
    "card placement reaches the other window under 1200ms",
    createdAt > 0 && boardDoneAt > 0 && boardMs > 0 && boardMs < 1200,
    boardDoneAt ? `${boardMs.toFixed(1)}ms` : "timeout"
  );

  // 3. Typing latency: from B's first input event in the open note editor to A's card text
  // update, with B's editor still open afterwards.
  const cardId = await pageB.evaluate(
    () => document.querySelector(".mn-card.is-selected")?.dataset.id || ""
  );
  const fieldSelector = cardId
    ? `.mn-card[data-id="${cardId}"] [data-field="text"]`
    : '.mn-card[data-type="note"] [data-field="text"]';
  await pageB.locator(fieldSelector).last().click();
  await pageB.waitForFunction(
    (selector) => Boolean([...document.querySelectorAll(selector)].at(-1)?.isContentEditable),
    fieldSelector,
    { timeout: 2000 }
  );
  const typedText = `latency typing ${Date.now()}`;
  await pageB.evaluate((selector) => {
    window.__typedAt = 0;
    [...document.querySelectorAll(selector)].at(-1)?.addEventListener("input", () => {
      if (!window.__typedAt) window.__typedAt = Date.now();
    });
  }, fieldSelector);
  const typingPending = pageA.evaluate(
    ({ cardId, text }) =>
      new Promise((resolve) => {
        const cards = document.getElementById("cards");
        let settled = false;
        const finish = (doneAt) => {
          if (settled) return;
          settled = true;
          observer.disconnect();
          clearTimeout(timer);
          resolve(doneAt);
        };
        const probeNow = () => {
          const fields = cardId
            ? [...document.querySelectorAll(`.mn-card[data-id="${cardId}"] [data-field="text"]`)]
            : [...document.querySelectorAll('.mn-card [data-field="text"]')];
          if (fields.some((el) => (el.innerText || "").includes(text))) finish(Date.now());
        };
        const observer = new MutationObserver(probeNow);
        observer.observe(cards, {
          childList: true,
          subtree: true,
          characterData: true,
          attributes: true,
          attributeFilter: ["contenteditable"],
        });
        const timer = setTimeout(() => finish(0), 3000);
        probeNow();
      }),
    { cardId, text: typedText }
  );
  await pageB.keyboard.type(typedText);
  const typingDoneAt = await typingPending;
  const typedAt = await pageB.evaluate(() => window.__typedAt);
  const typingMs = typingDoneAt && typedAt ? typingDoneAt - typedAt : 0;
  const editorStillOpen = await pageB.evaluate(async (selector) => {
    const store = await import("/js/store.js");
    const field = [...document.querySelectorAll(selector)].at(-1);
    return Boolean(store.state.editing && field?.isContentEditable);
  }, fieldSelector);
  check(
    "typing reaches the other window under 1500ms while the editor stays open",
    typedAt > 0 && typingDoneAt > 0 && typingMs > 0 && typingMs < 1500 && editorStillOpen,
    typingDoneAt ? `${typingMs.toFixed(1)}ms editorOpen=${editorStillOpen}` : "timeout"
  );
} catch (error) {
  check(`latency flow completed (${error.message})`, false);
} finally {
  await browser?.close();
  web.kill();
  relay.kill();
  await sleep(300);
  try {
    fs.rmSync(relayDataFile, { force: true });
  } catch {}
}

console.log(`\n${results.filter(Boolean).length}/${results.length} checks passed`);
process.exit(results.every(Boolean) ? 0 : 1);
