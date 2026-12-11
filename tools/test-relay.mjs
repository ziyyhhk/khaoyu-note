// Integration test for the standalone live relay (cloud/relay.mjs): two clients join one board
// room over SSE; presence and board snapshots posted by A reach B, and B can fetch the snapshot.
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];

function check(name, condition, detail = "") {
  results.push(Boolean(condition));
  console.log(`${condition ? "PASS" : "FAIL"}  ${name}${detail ? "  ::  " + detail : ""}`);
}

const port = await new Promise((resolve, reject) => {
  const probe = net.createServer();
  probe.once("error", reject);
  probe.listen(0, "127.0.0.1", () => {
    const chosen = probe.address().port;
    probe.close(() => resolve(chosen));
  });
});
const base = `http://127.0.0.1:${port}`;
const dataFile = path.join(os.tmpdir(), `khaoyu-relay-${process.pid}-${Date.now()}.json`);

let server = null;
let serverLog = "";
function startServer() {
  server = spawn(process.execPath, [path.join(root, "cloud", "relay.mjs")], {
    cwd: root,
    env: { ...process.env, PORT: String(port), RELAY_DATA_FILE: dataFile },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout.on("data", (chunk) => (serverLog += chunk.toString()));
  server.stderr.on("data", (chunk) => (serverLog += chunk.toString()));
  return server;
}

async function stopServer() {
  if (!server || server.exitCode !== null || server.signalCode !== null) return;
  const current = server;
  await new Promise((resolve) => {
    const fallback = setTimeout(resolve, 3000);
    fallback.unref?.();
    current.once("exit", () => {
      clearTimeout(fallback);
      resolve();
    });
    current.kill();
  });
}

startServer();

async function waitForServer() {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const response = await fetch(`${base}/health`);
      if (response.ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`relay did not start:\n${serverLog}`);
}

function collectEvents(tab, board = "room-1") {
  const events = [];
  const controller = new AbortController();
  const done = (async () => {
    const query = board ? `board=${board}&` : "";
    const response = await fetch(`${base}/events?${query}tab=${tab}`, {
      signal: controller.signal,
    });
    if (!response.ok || !response.body) throw new Error(`events status ${response.status}`);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { done: end, value } = await reader.read();
      if (end) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary;
      while ((boundary = buffer.indexOf("\n\n")) >= 0) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        let event = "";
        let data = "";
        for (const line of block.split("\n")) {
          if (line.startsWith("event: ")) event = line.slice(7);
          if (line.startsWith("data: ")) data += line.slice(6);
        }
        if (event && data) {
          try {
            events.push({ event, data: JSON.parse(data) });
          } catch {}
        }
      }
    }
  })();
  done.catch(() => {});
  return { events, stop: () => controller.abort() };
}

async function waitFor(eventList, predicate, label) {
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    const found = eventList.find(predicate);
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`timed out waiting for ${label}`);
}

const post = (pathname, body, tab) =>
  fetch(`${base}${pathname}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-khaoyu-tab": tab },
    body: JSON.stringify(body),
  });

let clientB;
let lobby;
try {
  await waitForServer();
  check("health responds", true);
  const config = await (await fetch(`${base}/config`)).json();
  check("config reports open auth without env", config.auth === "open" && config.googleClientId === "");

  clientB = collectEvents("tab-b");
  await waitFor(clientB.events, (entry) => entry.event === "ready", "ready event");

  const presenceResponse = await post(
    "/presence",
    { tab: "tab-a", boardId: "room-1", name: "Al", color: "#D64545", x: 120, y: 240 },
    "tab-a"
  );
  check("presence post accepted", presenceResponse.ok);
  const presence = await waitFor(
    clientB.events,
    (entry) => entry.event === "presence" && entry.data.tab === "tab-a",
    "presence event"
  );
  check(
    "presence reaches the other client intact",
    presence.data.name === "Al" && presence.data.x === 120 && presence.data.color === "#D64545",
    JSON.stringify(presence.data)
  );

  const boardResponse = await post(
    "/board",
    { tab: "tab-a", boardId: "room-1", updatedAt: 42000, data: { id: "room-1", title: "Relay Title", cards: [] } },
    "tab-a"
  );
  check("board post accepted", boardResponse.ok);
  const boardEvent = await waitFor(
    clientB.events,
    (entry) => entry.event === "board" && entry.data.boardId === "room-1",
    "board event"
  );
  check("board event carries the new version", boardEvent.data.updatedAt === 42000);
  const snapshot = await (await fetch(`${base}/board/room-1`)).json();
  check("snapshot can be fetched by the other client", snapshot.data?.title === "Relay Title");

  await post("/presence", { tab: "tab-a", boardId: "room-1", left: true }, "tab-a");
  const leave = await waitFor(
    clientB.events,
    (entry) => entry.event === "presence" && entry.data.tab === "tab-a" && entry.data.left,
    "leave event"
  );
  check("leaving reaches the other client", Boolean(leave));

  const googleResponse = await post("/auth/google", { idToken: "not-a-token" }, "tab-a");
  check("google sign-in fails cleanly when unconfigured", googleResponse.status >= 400);

  lobby = collectEvents("tab-lobby", null);
  await waitFor(lobby.events, (entry) => entry.event === "ready", "lobby ready event");
  const replayed = await waitFor(
    lobby.events,
    (entry) => entry.event === "board" && entry.data.boardId === "room-1",
    "lobby board replay"
  );
  check("lobby learns existing boards on connect", replayed.data.updatedAt === 42000);
  await post(
    "/board",
    { tab: "tab-a", boardId: "room-1", updatedAt: 43000, data: { id: "room-1", title: "Relay Title 2", cards: [] } },
    "tab-a"
  );
  const lobbyBoard = await waitFor(
    lobby.events,
    (entry) => entry.event === "board" && entry.data.updatedAt === 43000,
    "lobby board event"
  );
  check("lobby receives later board versions too", Boolean(lobbyBoard));

  // Board snapshots persist across a relay restart (presence does not need to).
  let persistedTitle = "";
  for (let attempt = 0; attempt < 50 && persistedTitle !== "Relay Title 2"; attempt += 1) {
    try {
      const persisted = JSON.parse(fs.readFileSync(dataFile, "utf8"));
      persistedTitle = String(persisted.boards?.["room-1"]?.data?.title || "");
    } catch {}
    if (persistedTitle !== "Relay Title 2") await new Promise((resolve) => setTimeout(resolve, 200));
  }
  clientB?.stop();
  lobby?.stop();
  clientB = undefined;
  lobby = undefined;
  await stopServer();
  startServer();
  await waitForServer();
  const restoredResponse = await fetch(`${base}/board/room-1`);
  const restored = restoredResponse.ok ? await restoredResponse.json() : {};
  check(
    "board snapshot persists across relay restart",
    restoredResponse.ok && restored.data?.title === "Relay Title 2" && restored.updatedAt === 43000,
    `status=${restoredResponse.status} title=${JSON.stringify(restored.data?.title || "")}`
  );
} catch (error) {
  check(`relay flow completed (${error.message})`, false);
} finally {
  clientB?.stop();
  lobby?.stop();
  await stopServer();
  try {
    fs.rmSync(dataFile, { force: true });
  } catch {}
}
console.log(`\n${results.filter(Boolean).length}/${results.length} checks passed`);
process.exit(results.every(Boolean) ? 0 : 1);
