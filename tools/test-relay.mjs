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
let clientAfterRestart;
let lobbyAfterRestart;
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

  const chatResponse = await post(
    "/chat",
    { tab: "tab-a", boardId: "room-1", name: "Al", color: "#D64545", text: "Hello from A", id: "chat-1", ts: 43001 },
    "tab-a"
  );
  check("chat post accepted", chatResponse.ok);
  const chatForB = await waitFor(
    clientB.events,
    (entry) => entry.event === "chat" && entry.data.text === "Hello from A",
    "chat event for room client"
  );
  check(
    "chat reaches the other room client intact",
    chatForB.data.boardId === "room-1" && chatForB.data.name === "Al" && chatForB.data.color === "#D64545" && chatForB.data.id === "chat-1",
    JSON.stringify(chatForB.data)
  );
  const chatForLobby = await waitFor(
    lobby.events,
    (entry) => entry.event === "chat" && entry.data.text === "Hello from A",
    "chat event for lobby client"
  );
  check("lobby receives chat too", Boolean(chatForLobby) && chatForLobby.data.boardId === "room-1", JSON.stringify(chatForLobby.data));

  // Board snapshots and chat persist across a relay restart (presence does not need to).
  let persistedTitle = "";
  let persistedChatText = "";
  for (
    let attempt = 0;
    attempt < 50 && (persistedTitle !== "Relay Title 2" || persistedChatText !== "Hello from A");
    attempt += 1
  ) {
    try {
      const persisted = JSON.parse(fs.readFileSync(dataFile, "utf8"));
      persistedTitle = String(persisted.boards?.["room-1"]?.data?.title || "");
      const persistedChat = Array.isArray(persisted.chat?.["room-1"]) ? persisted.chat["room-1"] : [];
      persistedChatText = String(persistedChat.find((entry) => entry?.text === "Hello from A")?.text || "");
    } catch {}
    if (persistedTitle !== "Relay Title 2" || persistedChatText !== "Hello from A") {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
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

  clientAfterRestart = collectEvents("tab-after-restart");
  const replayedChat = await waitFor(
    clientAfterRestart.events,
    (entry) => entry.event === "chat" && entry.data.text === "Hello from A",
    "chat replay on room connect after restart"
  );
  check(
    "chat history replays on a fresh room connect after restart",
    Boolean(replayedChat) && replayedChat.data.boardId === "room-1",
    JSON.stringify(replayedChat.data)
  );

  lobbyAfterRestart = collectEvents("tab-lobby-after-restart", null);
  const replayedLobbyChat = await waitFor(
    lobbyAfterRestart.events,
    (entry) => entry.event === "chat" && entry.data.text === "Hello from A",
    "chat replay on lobby connect after restart"
  );
  check(
    "chat history replays on a fresh lobby connect after restart",
    Boolean(replayedLobbyChat) && replayedLobbyChat.data.boardId === "room-1",
    JSON.stringify(replayedLobbyChat.data)
  );
  clientAfterRestart?.stop();
  lobbyAfterRestart?.stop();
  clientAfterRestart = undefined;
  lobbyAfterRestart = undefined;
} catch (error) {
  check(`relay flow completed (${error.message})`, false);
} finally {
  clientB?.stop();
  lobby?.stop();
  clientAfterRestart?.stop();
  lobbyAfterRestart?.stop();
  await stopServer();
  try {
    fs.rmSync(dataFile, { force: true });
  } catch {}
}
console.log(`\n${results.filter(Boolean).length}/${results.length} checks passed`);
process.exit(results.every(Boolean) ? 0 : 1);
