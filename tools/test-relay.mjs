// Integration test for the standalone live relay (cloud/relay.mjs): two clients join one board
// room over SSE; presence and board snapshots posted by A reach B, and B can fetch the snapshot.
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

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
// Windows cannot deliver SIGTERM to a child process, so a preload emits the same signal on stdin.
const triggerFile = path.join(os.tmpdir(), `khaoyu-relay-trigger-${process.pid}-${Date.now()}.mjs`);
if (process.platform === "win32") {
  fs.writeFileSync(
    triggerFile,
    'process.stdin.setEncoding("utf8");\nprocess.stdin.on("data", (chunk) => {\n  if (String(chunk).includes("shutdown")) process.emit("SIGTERM");\n});\n'
  );
}

let server = null;
let serverLog = "";

function waitForExit(child, timeout = 15000) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise((resolve) => {
    const fallback = setTimeout(() => resolve({ code: null, signal: null }), timeout);
    fallback.unref?.();
    child.once("exit", (code, signal) => {
      clearTimeout(fallback);
      resolve({ code, signal });
    });
  });
}

function startServer(dataFileOverride = dataFile) {
  const args = [];
  if (process.platform === "win32") args.push("--import", pathToFileURL(triggerFile).href);
  args.push(path.join(root, "cloud", "relay.mjs"));
  server = spawn(process.execPath, args, {
    cwd: root,
    env: { ...process.env, PORT: String(port), RELAY_DATA_FILE: dataFileOverride },
    stdio: ["pipe", "pipe", "pipe"],
  });
  server.stdout.on("data", (chunk) => (serverLog += chunk.toString()));
  server.stderr.on("data", (chunk) => (serverLog += chunk.toString()));
  return server;
}

async function stopServer(signal = null) {
  if (!server || server.exitCode !== null || server.signalCode !== null) {
    return { code: server?.exitCode ?? null, signal: server?.signalCode ?? null };
  }
  const current = server;
  const exited = waitForExit(current);
  if (signal) current.kill(signal);
  else current.kill();
  return exited;
}

// Seed an old-format data file (no rev) to prove legacy snapshots load as revision 0.
fs.writeFileSync(
  dataFile,
  JSON.stringify({ boards: { legacy: { updatedAt: 111, data: { id: "legacy", title: "Legacy Board" } } }, chat: {} })
);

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
let clientRoom2;
let lobbyPresence;
let clientAfterRestart;
let lobbyAfterRestart;
let oversizedClient;
let freshDataFile = null;
try {
  await waitForServer();
  check("health responds", true);
  const health = await (await fetch(`${base}/health`)).json();
  const config = await (await fetch(`${base}/config`)).json();
  const firstEpoch = config.epoch;
  check(
    "config and health expose the relay epoch",
    typeof firstEpoch === "string" && firstEpoch.length > 0 && health.ok === true && health.epoch === firstEpoch,
    JSON.stringify({ configEpoch: config.epoch, healthEpoch: health.epoch })
  );
  check("config reports open auth without env", config.auth === "open" && config.googleClientId === "");
  const legacySnapshot = await (await fetch(`${base}/board/legacy`)).json();
  check(
    "old data files without rev load as revision 0",
    legacySnapshot.rev === 0 && legacySnapshot.data?.title === "Legacy Board",
    JSON.stringify({ rev: legacySnapshot.rev, title: legacySnapshot.data?.title })
  );
  check(
    "board snapshot exposes the relay epoch",
    legacySnapshot.epoch === firstEpoch,
    JSON.stringify({ epoch: legacySnapshot.epoch })
  );

  // A second relay on the same port must fail loudly instead of hanging or crashing obscurely.
  const duplicate = spawn(process.execPath, [path.join(root, "cloud", "relay.mjs")], {
    cwd: root,
    env: { ...process.env, PORT: String(port), RELAY_DATA_FILE: dataFile },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let duplicateStderr = "";
  duplicate.stderr.on("data", (chunk) => (duplicateStderr += chunk.toString()));
  const duplicateExit = await waitForExit(duplicate);
  check("a second relay on the same port exits with code 1", duplicateExit.code === 1, JSON.stringify(duplicateExit));
  check(
    "the port-in-use failure names the port",
    duplicateStderr.includes("already in use") && duplicateStderr.includes(String(port)),
    duplicateStderr.trim().split("\n")[0] || "(no stderr)"
  );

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

  const validAvatar =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=";
  const avatarResponse = await post(
    "/presence",
    { tab: "tab-a", boardId: "room-1", name: "AlAvatar", color: "#D64545", avatar: validAvatar, x: 121, y: 241 },
    "tab-a"
  );
  check("presence with avatar post accepted", avatarResponse.ok);
  const avatarPresence = await waitFor(
    clientB.events,
    (entry) => entry.event === "presence" && entry.data.tab === "tab-a" && entry.data.name === "AlAvatar",
    "presence event with avatar"
  );
  check(
    "presence with valid avatar reaches the other client intact",
    avatarPresence.data.avatar === validAvatar,
    JSON.stringify({ avatarLength: String(avatarPresence.data.avatar || "").length })
  );

  const replayClient = collectEvents("tab-c");
  try {
    const replayedAvatarPresence = await waitFor(
      replayClient.events,
      (entry) => entry.event === "presence" && entry.data.tab === "tab-a" && entry.data.name === "AlAvatar",
      "presence avatar replay"
    );
    check(
      "presence avatar replays to a late joiner",
      replayedAvatarPresence.data.avatar === validAvatar,
      JSON.stringify({ avatarLength: String(replayedAvatarPresence.data.avatar || "").length })
    );
  } finally {
    replayClient.stop();
  }

  const oversizedAvatar = `data:image/png;base64,${"A".repeat(20001)}`;
  await post(
    "/presence",
    { tab: "tab-a", boardId: "room-1", name: "AlBig", color: "#D64545", avatar: oversizedAvatar, x: 122, y: 242 },
    "tab-a"
  );
  const oversizedPresence = await waitFor(
    clientB.events,
    (entry) => entry.event === "presence" && entry.data.tab === "tab-a" && entry.data.name === "AlBig",
    "presence event with oversized avatar"
  );
  check(
    "presence with oversized avatar is stripped",
    !oversizedPresence.data.avatar,
    JSON.stringify({ avatarLength: String(oversizedPresence.data.avatar || "").length })
  );

  await post(
    "/presence",
    {
      tab: "tab-a",
      boardId: "room-1",
      name: "AlBad",
      color: "#D64545",
      avatar: "https://example.com/avatar.png",
      x: 123,
      y: 243,
    },
    "tab-a"
  );
  const badAvatarPresence = await waitFor(
    clientB.events,
    (entry) => entry.event === "presence" && entry.data.tab === "tab-a" && entry.data.name === "AlBad",
    "presence event with non-data avatar"
  );
  check(
    "presence with non-data avatar is stripped",
    !badAvatarPresence.data.avatar,
    JSON.stringify({ avatarLength: String(badAvatarPresence.data.avatar || "").length })
  );

  // Profile-only heartbeats (no cursor) must still refresh lastSeen, or an idle friend is pruned.
  const beforeProfileOnly = await waitFor(
    clientB.events,
    (entry) => entry.event === "presence" && entry.data.tab === "tab-a" && entry.data.name === "AlBad",
    "presence before the profile-only heartbeat"
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  const profileOnlyResponse = await post(
    "/presence",
    { tab: "tab-a", boardId: "room-1", name: "AlProfile", color: "#805AD5" },
    "tab-a"
  );
  check("profile-only presence post accepted", profileOnlyResponse.ok);
  const profileOnly = await waitFor(
    clientB.events,
    (entry) => entry.event === "presence" && entry.data.tab === "tab-a" && entry.data.name === "AlProfile",
    "profile-only presence event"
  );
  check(
    "profile-only presence keeps the last cursor",
    profileOnly.data.x === 123 && profileOnly.data.y === 243,
    JSON.stringify({ x: profileOnly.data.x, y: profileOnly.data.y })
  );
  check(
    "profile-only presence refreshes lastSeen",
    Number(profileOnly.data.lastSeen) > Number(beforeProfileOnly.data.lastSeen),
    `${beforeProfileOnly.data.lastSeen} -> ${profileOnly.data.lastSeen}`
  );

  // The heartbeat flag must survive the relay rebuild: receivers use it to avoid refreshing
  // cursorAt for a stationary friend, and a following real coordinate post must clear it.
  const heartbeatResponse = await post(
    "/presence",
    { tab: "tab-a", boardId: "room-1", name: "AlHeartbeat", color: "#805AD5", heartbeat: true },
    "tab-a"
  );
  check("heartbeat presence post accepted", heartbeatResponse.ok);
  const heartbeatPresence = await waitFor(
    clientB.events,
    (entry) => entry.event === "presence" && entry.data.tab === "tab-a" && entry.data.name === "AlHeartbeat",
    "heartbeat presence event"
  );
  check(
    "heartbeat flag reaches the other client",
    heartbeatPresence.data.heartbeat === true,
    JSON.stringify(heartbeatPresence.data)
  );
  const heartbeatReplayClient = collectEvents("tab-heartbeat-replay");
  try {
    const replayedHeartbeat = await waitFor(
      heartbeatReplayClient.events,
      (entry) => entry.event === "presence" && entry.data.tab === "tab-a" && entry.data.name === "AlHeartbeat",
      "heartbeat presence replay"
    );
    check(
      "heartbeat flag replays to a late joiner",
      replayedHeartbeat.data.heartbeat === true,
      JSON.stringify(replayedHeartbeat.data)
    );
  } finally {
    heartbeatReplayClient.stop();
  }
  const afterHeartbeatResponse = await post(
    "/presence",
    { tab: "tab-a", boardId: "room-1", name: "AlAfterHeartbeat", color: "#805AD5", x: 124, y: 244 },
    "tab-a"
  );
  check("a real coordinate presence post after a heartbeat is accepted", afterHeartbeatResponse.ok);
  const afterHeartbeat = await waitFor(
    clientB.events,
    (entry) => entry.event === "presence" && entry.data.tab === "tab-a" && entry.data.name === "AlAfterHeartbeat",
    "presence event after heartbeat"
  );
  check(
    "a real coordinate post arrives without heartbeat:true",
    afterHeartbeat.data.heartbeat === undefined && afterHeartbeat.data.x === 124 && afterHeartbeat.data.y === 244,
    JSON.stringify(afterHeartbeat.data)
  );

  const cursorlessResponse = await post(
    "/presence",
    { tab: "tab-cursorless", boardId: "room-1", name: "NoCursor" },
    "tab-cursorless"
  );
  check("profile-only presence for a new tab accepted", cursorlessResponse.ok);
  const cursorlessPresence = await waitFor(
    clientB.events,
    (entry) => entry.event === "presence" && entry.data.tab === "tab-cursorless" && entry.data.name === "NoCursor",
    "cursorless presence event"
  );
  check(
    "a new profile-only presence starts cursorless at 0,0",
    cursorlessPresence.data.x === 0 && cursorlessPresence.data.y === 0 && cursorlessPresence.data.cursorless === true,
    JSON.stringify(cursorlessPresence.data)
  );

  const cursorBackResponse = await post(
    "/presence",
    { tab: "tab-cursorless", boardId: "room-1", name: "NoCursor", x: 11, y: 22 },
    "tab-cursorless"
  );
  check("a later cursor presence for a cursorless tab accepted", cursorBackResponse.ok);
  const cursorBack = await waitFor(
    clientB.events,
    (entry) => entry.event === "presence" && entry.data.tab === "tab-cursorless" && entry.data.x === 11 && entry.data.y === 22,
    "cursor presence after cursorless"
  );
  check("a real cursor clears the cursorless flag", cursorBack.data.cursorless === undefined, JSON.stringify(cursorBack.data));

  const partialCoordsResponse = await post("/presence", { tab: "tab-a", boardId: "room-1", x: 5 }, "tab-a");
  check("presence with only one coordinate is rejected", partialCoordsResponse.status === 400);

  // Presence and board metadata are global; only chat stays inside a room.
  clientRoom2 = collectEvents("tab-room2", "room-2");
  await waitFor(clientRoom2.events, (entry) => entry.event === "ready", "room-2 ready event");
  lobbyPresence = collectEvents("tab-lobby-presence", null);
  await waitFor(lobbyPresence.events, (entry) => entry.event === "ready", "early lobby ready event");

  const crossPresenceResponse = await post(
    "/presence",
    { tab: "tab-a", boardId: "room-1", name: "AlCross", color: "#2F855A", x: 130, y: 250 },
    "tab-a"
  );
  check("presence for another room is accepted", crossPresenceResponse.ok);
  const crossRoomPresence = await waitFor(
    clientRoom2.events,
    (entry) => entry.event === "presence" && entry.data.tab === "tab-a" && entry.data.name === "AlCross",
    "presence event in room-2"
  );
  check(
    "presence reaches a client in a different room",
    crossRoomPresence.data.boardId === "room-1" && crossRoomPresence.data.x === 130 && crossRoomPresence.data.y === 250,
    JSON.stringify(crossRoomPresence.data)
  );
  const crossLobbyPresence = await waitFor(
    lobbyPresence.events,
    (entry) => entry.event === "presence" && entry.data.tab === "tab-a" && entry.data.name === "AlCross",
    "presence event in the lobby"
  );
  check(
    "presence reaches a lobby client",
    crossLobbyPresence.data.boardId === "room-1",
    JSON.stringify(crossLobbyPresence.data)
  );

  // Presence is not tied to the SSE connection: close a room client, reconnect as the same tab,
  // and the presence entry must still be replayed.
  const selfPresenceResponse = await post(
    "/presence",
    { tab: "tab-b", boardId: "room-1", name: "Bob", color: "#2B6CB0", x: 140, y: 260 },
    "tab-b"
  );
  check("presence for the reconnecting client is accepted", selfPresenceResponse.ok);
  clientB.stop();
  await new Promise((resolve) => setTimeout(resolve, 300));
  clientB = collectEvents("tab-b");
  const replayedPresence = await waitFor(
    clientB.events,
    (entry) => entry.event === "presence" && entry.data.tab === "tab-b" && entry.data.name === "Bob",
    "presence replay after reconnect"
  );
  check(
    "presence survives an SSE close and reconnect within the grace window",
    replayedPresence.data.boardId === "room-1",
    JSON.stringify(replayedPresence.data)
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
  check("board event carries the first revision", boardEvent.data.rev === 1, JSON.stringify(boardEvent.data));
  check("board event carries the relay epoch", boardEvent.data.epoch === firstEpoch, JSON.stringify(boardEvent.data));
  const boardEventRoom2 = await waitFor(
    clientRoom2.events,
    (entry) => entry.event === "board" && entry.data.boardId === "room-1" && entry.data.updatedAt === 42000,
    "board event in room-2"
  );
  check(
    "board metadata reaches a client in a different room",
    boardEventRoom2.data.rev === 1,
    JSON.stringify(boardEventRoom2.data)
  );
  const boardEventLobby = await waitFor(
    lobbyPresence.events,
    (entry) => entry.event === "board" && entry.data.boardId === "room-1" && entry.data.updatedAt === 42000,
    "board event in the early lobby"
  );
  check("board metadata reaches the lobby", boardEventLobby.data.rev === 1, JSON.stringify(boardEventLobby.data));
  const snapshot = await (await fetch(`${base}/board/room-1`)).json();
  check("snapshot can be fetched by the other client", snapshot.data?.title === "Relay Title");
  check("snapshot exposes the first revision", snapshot.rev === 1, JSON.stringify({ rev: snapshot.rev }));
  clientRoom2.stop();
  clientRoom2 = undefined;
  lobbyPresence.stop();
  lobbyPresence = undefined;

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
  check("replayed board meta carries the relay epoch", replayed.data.epoch === firstEpoch, JSON.stringify(replayed.data));

  // Revisions: a stale baseRev is rejected with the current revision, then a retry wins.
  const revBefore = await (await fetch(`${base}/board/room-1`)).json();
  const staleResponse = await post(
    "/board",
    { tab: "tab-a", boardId: "room-1", updatedAt: 42500, baseRev: 0, data: { id: "room-1", title: "Stale Title", cards: [] } },
    "tab-a"
  );
  const staleBody = await staleResponse.json();
  check(
    "stale baseRev is rejected with the current revision",
    staleResponse.status === 409 &&
      staleBody.error === "rev-conflict" &&
      staleBody.rev === revBefore.rev &&
      staleBody.updatedAt === revBefore.updatedAt,
    JSON.stringify(staleBody)
  );
  const staleSnapshot = await (await fetch(`${base}/board/room-1`)).json();
  check(
    "stale write does not overwrite the snapshot",
    staleSnapshot.data?.title === "Relay Title" && staleSnapshot.rev === revBefore.rev,
    JSON.stringify({ rev: staleSnapshot.rev, title: staleSnapshot.data?.title })
  );

  const retryResponse = await post(
    "/board",
    { tab: "tab-a", boardId: "room-1", updatedAt: 42500, baseRev: revBefore.rev, data: { id: "room-1", title: "Relay Title Retry", cards: [] } },
    "tab-a"
  );
  const retryBody = await retryResponse.json();
  check(
    "retry with the current baseRev succeeds",
    retryResponse.ok && retryBody.rev === revBefore.rev + 1,
    JSON.stringify(retryBody)
  );
  const retrySnapshot = await (await fetch(`${base}/board/room-1`)).json();
  check(
    "snapshot holds the retry data",
    retrySnapshot.data?.title === "Relay Title Retry" && retrySnapshot.rev === retryBody.rev,
    JSON.stringify({ rev: retrySnapshot.rev, title: retrySnapshot.data?.title })
  );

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
  const latestBoardEvent = await waitFor(
    clientB.events,
    (entry) => entry.event === "board" && entry.data.boardId === "room-1" && entry.data.updatedAt === 43000,
    "latest board event for the room client"
  );
  check(
    "board rev increases monotonically",
    boardEvent.data.rev === 1 && retryBody.rev === 2 && latestBoardEvent.data.rev === 3,
    JSON.stringify([boardEvent.data.rev, retryBody.rev, latestBoardEvent.data.rev])
  );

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
  check(
    "board rev persists across relay restart",
    restored.rev === latestBoardEvent.data.rev,
    `rev=${restored.rev} expected=${latestBoardEvent.data.rev}`
  );
  const afterRestartResponse = await post(
    "/board",
    { tab: "tab-a", boardId: "room-1", updatedAt: 44000, baseRev: restored.rev, data: { id: "room-1", title: "Relay Title 3", cards: [] } },
    "tab-a"
  );
  const afterRestartBody = await afterRestartResponse.json();
  check(
    "board rev keeps increasing after a relay restart",
    afterRestartResponse.ok && afterRestartBody.rev === (restored.rev || 0) + 1,
    JSON.stringify(afterRestartBody)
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

  const badDeleteResponse = await post("/board-delete", { tab: "tab-a", boardId: "" }, "tab-a");
  check("board-delete without boardId is rejected", badDeleteResponse.status === 400);

  const deleteResponse = await post("/board-delete", { tab: "tab-a", boardId: "room-1" }, "tab-a");
  check("board-delete post accepted", deleteResponse.ok);
  const roomRemoved = await waitFor(
    clientAfterRestart.events,
    (entry) => entry.event === "board" && entry.data.boardId === "room-1" && entry.data.removed === true,
    "board removal event for room client"
  );
  check(
    "board-delete reaches the room client with removed:true",
    Boolean(roomRemoved) && roomRemoved.data.removed === true,
    JSON.stringify(roomRemoved.data)
  );
  check("board-delete event carries rev 0", roomRemoved.data.rev === 0, JSON.stringify(roomRemoved.data));
  check("board-delete event carries the relay epoch", roomRemoved.data.epoch === firstEpoch, JSON.stringify(roomRemoved.data));
  const lobbyRemoved = await waitFor(
    lobbyAfterRestart.events,
    (entry) => entry.event === "board" && entry.data.boardId === "room-1" && entry.data.removed === true,
    "board removal event for lobby client"
  );
  check(
    "board-delete reaches the lobby client with removed:true",
    Boolean(lobbyRemoved) && lobbyRemoved.data.removed === true,
    JSON.stringify(lobbyRemoved.data)
  );
  const afterDeleteResponse = await fetch(`${base}/board/room-1`);
  check("board snapshot is gone after board-delete", afterDeleteResponse.status === 404, `status=${afterDeleteResponse.status}`);

  // Deleted boards must not linger on disk: chat is cleared too and the room leaves the data file.
  const postDeleteClient = collectEvents("tab-post-delete", "room-1");
  await waitFor(postDeleteClient.events, (entry) => entry.event === "ready", "post-delete ready event");
  await new Promise((resolve) => setTimeout(resolve, 400));
  check(
    "board-delete clears the room chat history",
    postDeleteClient.events.every((entry) => entry.event !== "chat" || entry.data.boardId !== "room-1"),
    JSON.stringify(postDeleteClient.events.filter((entry) => entry.event === "chat").map((entry) => entry.data.text))
  );
  postDeleteClient.stop();

  let persistedAfterDelete = null;
  for (let attempt = 0; attempt < 75 && !persistedAfterDelete; attempt += 1) {
    try {
      const persisted = JSON.parse(fs.readFileSync(dataFile, "utf8"));
      if (!persisted.boards?.["room-1"] && !(persisted.chat?.["room-1"]?.length)) persistedAfterDelete = persisted;
    } catch {}
    if (!persistedAfterDelete) await new Promise((resolve) => setTimeout(resolve, 200));
  }
  check(
    "board-delete removes the room from the persisted data file",
    Boolean(persistedAfterDelete),
    persistedAfterDelete ? "" : "room-1 still present after 15s"
  );

  clientAfterRestart?.stop();
  lobbyAfterRestart?.stop();
  clientAfterRestart = undefined;
  lobbyAfterRestart = undefined;

  // Rapid updates must persist the newest state, never an older overlapping write.
  let burstTitle = "";
  let burstOk = true;
  for (let index = 0; index < 8; index += 1) {
    burstTitle = `Burst ${index}`;
    const burstResponse = await post(
      "/board",
      { tab: "tab-a", boardId: "burst-room", updatedAt: 46000 + index, data: { id: "burst-room", title: burstTitle, cards: [] } },
      "tab-a"
    );
    if (!burstResponse.ok) burstOk = false;
  }
  check("rapid board updates are accepted", burstOk);
  let persistedBurst = "";
  for (let attempt = 0; attempt < 50 && persistedBurst !== burstTitle; attempt += 1) {
    try {
      persistedBurst = String(JSON.parse(fs.readFileSync(dataFile, "utf8")).boards?.["burst-room"]?.data?.title || "");
    } catch {}
    if (persistedBurst !== burstTitle) await new Promise((resolve) => setTimeout(resolve, 200));
  }
  check(
    "rapid board updates persist the newest state",
    persistedBurst === burstTitle,
    `persisted=${JSON.stringify(persistedBurst)} newest=${JSON.stringify(burstTitle)}`
  );

  // Oversized boards sync live (accepted, broadcast, fetchable) but are skipped by persistence:
  // after a restart the oversized board is gone while small boards still persist (checked below,
  // after the SIGTERM flush restart).
  oversizedClient = collectEvents("tab-oversized-b", "oversized-room");
  await waitFor(oversizedClient.events, (entry) => entry.event === "ready", "oversized ready event");
  const smallOversizedResponse = await post(
    "/board",
    { tab: "tab-a", boardId: "oversized-room", updatedAt: 47000, data: { id: "oversized-room", title: "Small Before Oversized", cards: [] } },
    "tab-a"
  );
  const smallOversizedBody = await smallOversizedResponse.json();
  check(
    "small board before oversized accepted",
    smallOversizedResponse.ok && typeof smallOversizedBody.rev === "number",
    JSON.stringify({ status: smallOversizedResponse.status, ...smallOversizedBody })
  );
  const oversizedResponse = await post(
    "/board",
    {
      tab: "tab-a",
      boardId: "oversized-room",
      updatedAt: 47001,
      baseRev: smallOversizedBody.rev,
      data: { id: "oversized-room", title: "Too Big", blob: "x".repeat(4 * 1024 * 1024 + 1024) },
    },
    "tab-a"
  );
  const oversizedBody = await oversizedResponse.json();
  check(
    "a board over 4 MB is accepted with 200 and a new revision",
    oversizedResponse.status === 200 && oversizedBody.ok === true && oversizedBody.rev === smallOversizedBody.rev + 1,
    JSON.stringify({ status: oversizedResponse.status, ...oversizedBody })
  );
  const oversizedEvent = await waitFor(
    oversizedClient.events,
    (entry) => entry.event === "board" && entry.data.boardId === "oversized-room" && entry.data.rev === oversizedBody.rev,
    "oversized board event"
  );
  check(
    "second client receives the oversized board event live",
    Boolean(oversizedEvent) && oversizedEvent.data.updatedAt === 47001 && oversizedEvent.data.epoch === firstEpoch,
    JSON.stringify(oversizedEvent.data)
  );
  const liveOversizedResponse = await fetch(`${base}/board/oversized-room`);
  const liveOversized = liveOversizedResponse.ok ? await liveOversizedResponse.json() : {};
  check(
    "oversized snapshot can be fetched live with the new revision",
    liveOversizedResponse.ok &&
      liveOversized.data?.title === "Too Big" &&
      liveOversized.rev === oversizedBody.rev &&
      liveOversized.epoch === firstEpoch &&
      typeof liveOversized.data?.blob === "string" &&
      liveOversized.data.blob.length > 4 * 1024 * 1024,
    JSON.stringify({
      status: liveOversizedResponse.status,
      rev: liveOversized.rev,
      expected: oversizedBody.rev,
      title: liveOversized.data?.title,
      blobLength: liveOversized.data?.blob?.length || 0,
    })
  );
  oversizedClient.stop();
  oversizedClient = undefined;

  // A debounced write that has not fired yet must be flushed when the relay gets SIGTERM.
  const flushResponse = await post(
    "/board",
    { tab: "tab-a", boardId: "flush-room", updatedAt: 48000, data: { id: "flush-room", title: "Flushed Title", cards: [] } },
    "tab-a"
  );
  check("board posted right before shutdown accepted", flushResponse.ok);
  let flushExit;
  if (process.platform === "win32") {
    server.stdin.write("shutdown\n");
    flushExit = await waitForExit(server);
  } else {
    flushExit = await stopServer("SIGTERM");
  }
  check("the relay exits with code 0 on SIGTERM", flushExit.code === 0, JSON.stringify(flushExit));
  startServer();
  await waitForServer();
  const oversizedAfterRestartResponse = await fetch(`${base}/board/oversized-room`);
  check(
    "oversized board is not persisted across relay restart",
    oversizedAfterRestartResponse.status === 404,
    `status=${oversizedAfterRestartResponse.status}`
  );
  const configAfterRestart = await (await fetch(`${base}/config`)).json();
  const healthAfterRestart = await (await fetch(`${base}/health`)).json();
  check(
    "epoch is stable across a restart with the same data file",
    configAfterRestart.epoch === firstEpoch && healthAfterRestart.epoch === firstEpoch,
    JSON.stringify({ before: firstEpoch, configEpoch: configAfterRestart.epoch, healthEpoch: healthAfterRestart.epoch })
  );
  const flushedResponse = await fetch(`${base}/board/flush-room`);
  const flushed = flushedResponse.ok ? await flushedResponse.json() : {};
  check(
    "a board posted right before SIGTERM survives the restart",
    flushedResponse.ok && flushed.data?.title === "Flushed Title",
    `status=${flushedResponse.status} title=${JSON.stringify(flushed.data?.title || "")}`
  );

  // A fresh data file gets a fresh epoch, so clients reset their revision cache (revisions
  // restart at 1 on a recreated relay and stale cached revs would otherwise swallow events).
  freshDataFile = path.join(os.tmpdir(), `khaoyu-relay-fresh-${process.pid}-${Date.now()}.json`);
  try {
    fs.rmSync(freshDataFile, { force: true });
  } catch {}
  let freshExit;
  if (process.platform === "win32") {
    server.stdin.write("shutdown\n");
    freshExit = await waitForExit(server);
  } else {
    freshExit = await stopServer("SIGTERM");
  }
  check("the relay exits with code 0 before the fresh-epoch restart", freshExit.code === 0, JSON.stringify(freshExit));
  startServer(freshDataFile);
  await waitForServer();
  const freshConfig = await (await fetch(`${base}/config`)).json();
  const freshHealth = await (await fetch(`${base}/health`)).json();
  check(
    "epoch changes when a fresh data file is used",
    typeof freshConfig.epoch === "string" &&
      freshConfig.epoch.length > 0 &&
      freshConfig.epoch !== firstEpoch &&
      freshHealth.epoch === freshConfig.epoch,
    JSON.stringify({ before: firstEpoch, after: freshConfig.epoch, healthEpoch: freshHealth.epoch })
  );
} catch (error) {
  check(`relay flow completed (${error.message})`, false);
} finally {
  clientB?.stop();
  lobby?.stop();
  clientRoom2?.stop();
  lobbyPresence?.stop();
  clientAfterRestart?.stop();
  lobbyAfterRestart?.stop();
  oversizedClient?.stop();
  await stopServer();
  try {
    fs.rmSync(dataFile, { force: true });
  } catch {}
  try {
    if (freshDataFile) fs.rmSync(freshDataFile, { force: true });
  } catch {}
  try {
    fs.rmSync(triggerFile, { force: true });
  } catch {}
}
console.log(`\n${results.filter(Boolean).length}/${results.length} checks passed`);
process.exit(results.every(Boolean) ? 0 : 1);
