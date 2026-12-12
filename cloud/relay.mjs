// Khaoyu Note live relay: presence cursors and board snapshots for people who are not on the
// same network. Zero dependencies — deploy the folder's parent repo file anywhere Node runs
// (Render, Fly.io, Railway free tiers all work: start command `node cloud/relay.mjs`).
//
// Env: PORT, RELAY_TOKEN (shared secret, optional), GOOGLE_CLIENT_ID (enables Gmail sign-in),
// RELAY_DATA_FILE (board snapshot file, defaults to relay-data.json beside this file).
// Sessions from Google sign-in and presence are kept in memory; restart signs everyone out again.
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PORT = Number(process.env.PORT || 8787);
const RELAY_TOKEN = process.env.RELAY_TOKEN || "";
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || "";
const DATA_FILE =
  process.env.RELAY_DATA_FILE || path.join(path.dirname(fileURLToPath(import.meta.url)), "relay-data.json");
const MAX_SNAPSHOT_BYTES = 4 * 1024 * 1024;

const rooms = new Map(); // boardId -> { clients:Set, presence:Map, board:{updatedAt,data}|null, chat:Array }
const lobbyClients = new Set(); // tabbed clients with no board room: they hear about every board
const sessions = new Map(); // token -> { email, name, picture }
let googleCerts = null;
let googleCertsAt = 0;

function roomFor(boardId) {
  let room = rooms.get(boardId);
  if (!room) {
    room = { clients: new Set(), presence: new Map(), board: null, chat: [], lastSeen: Date.now() };
    rooms.set(boardId, room);
  }
  room.lastSeen = Date.now();
  return room;
}

// Board snapshots and recent chat persist to disk so a restart does not lose shared boards.
// Presence and sessions stay in memory only. A missing or corrupt data file is ignored silently,
// and older files that only carry boards load unchanged.
function loadPersistedBoards() {
  try {
    const parsed = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
    const boards = parsed?.boards;
    if (boards && typeof boards === "object") {
      for (const [boardId, snapshot] of Object.entries(boards)) {
        if (!boardId) continue;
        if (!snapshot || typeof snapshot !== "object" || !snapshot.data || typeof snapshot.data !== "object") continue;
        roomFor(boardId).board = { updatedAt: Number(snapshot.updatedAt) || 0, data: snapshot.data };
      }
    }
    const chat = parsed?.chat;
    if (chat && typeof chat === "object") {
      for (const [boardId, messages] of Object.entries(chat)) {
        if (!boardId || !Array.isArray(messages)) continue;
        const valid = messages.filter((msg) => msg && typeof msg === "object").slice(-50);
        if (valid.length) roomFor(boardId).chat = valid;
      }
    }
  } catch {}
}

let persistTimer = null;
let persistSeq = 0;
let largeSnapshotLogged = false;

function schedulePersist() {
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    persistTimer = null;
    void persistBoards();
  }, 800);
  persistTimer.unref?.();
}

async function persistBoards() {
  try {
    const boards = {};
    const chat = {};
    for (const [boardId, room] of rooms) {
      if (Array.isArray(room.chat) && room.chat.length) chat[boardId] = room.chat.slice(-50);
      if (!room.board) continue;
      let serialized;
      try {
        serialized = JSON.stringify(room.board.data);
      } catch {
        continue;
      }
      if (serialized === undefined) continue;
      if (Buffer.byteLength(serialized, "utf8") > MAX_SNAPSHOT_BYTES) {
        if (!largeSnapshotLogged) {
          largeSnapshotLogged = true;
          console.error(`Skipping persisted board snapshot larger than 4 MB: ${boardId}`);
        }
        continue;
      }
      boards[boardId] = { updatedAt: room.board.updatedAt, data: room.board.data };
    }
    const payload = JSON.stringify({ boards, chat });
    await fs.promises.mkdir(path.dirname(DATA_FILE), { recursive: true });
    const tmpFile = `${DATA_FILE}.tmp-${process.pid}-${++persistSeq}`;
    await fs.promises.writeFile(tmpFile, payload, "utf8");
    await fs.promises.rename(tmpFile, DATA_FILE);
  } catch (error) {
    console.error(`Failed to persist relay boards: ${error?.message || error}`);
  }
}

loadPersistedBoards();

function cors(response) {
  response.setHeader("Access-Control-Allow-Origin", "*");
  response.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  response.setHeader("Access-Control-Allow-Headers", "content-type, authorization, x-relay-token, x-khaoyu-tab");
}

function sendJson(response, status, value) {
  const body = JSON.stringify(value);
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  response.end(body);
}

function authorized(request, url) {
  if (!RELAY_TOKEN && !GOOGLE_CLIENT_ID) return true;
  const header = String(request.headers.authorization || "");
  const bearer = header.startsWith("Bearer ") ? header.slice(7) : "";
  const supplied = bearer || String(url.searchParams.get("token") || request.headers["x-relay-token"] || "");
  if (RELAY_TOKEN && supplied === RELAY_TOKEN) return true;
  return Boolean(supplied && sessions.has(supplied));
}

function writeEvent(client, event, data) {
  try {
    client.response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    return true;
  } catch {
    return false;
  }
}

function broadcast(room, senderTab, event, data) {
  for (const client of room.clients) {
    if (client.tab === senderTab) continue;
    if (!writeEvent(client, event, data)) room.clients.delete(client);
  }
}

function broadcastLobby(event, data, exceptTab) {
  for (const client of lobbyClients) {
    if (client.tab === exceptTab) continue;
    if (!writeEvent(client, event, data)) lobbyClients.delete(client);
  }
}

async function verifyGoogleToken(idToken) {
  if (!GOOGLE_CLIENT_ID) throw new Error("Google sign-in is not configured");
  const parts = String(idToken || "").split(".");
  if (parts.length !== 3) throw new Error("Invalid token");
  const decode = (part) => Buffer.from(part.replace(/-/g, "+").replace(/_/g, "/"), "base64");
  const header = JSON.parse(decode(parts[0]).toString("utf8"));
  const payload = JSON.parse(decode(parts[1]).toString("utf8"));
  if (!googleCerts || Date.now() - googleCertsAt > 3600_000) {
    const response = await fetch("https://www.googleapis.com/oauth2/v3/certs");
    googleCerts = await response.json();
    googleCertsAt = Date.now();
  }
  const jwk = googleCerts.keys?.find((key) => key.kid === header.kid);
  if (!jwk) throw new Error("Unknown signing key");
  const key = crypto.createPublicKey({ key: jwk, format: "jwk" });
  const ok = crypto.verify("RSA-SHA256", Buffer.from(`${parts[0]}.${parts[1]}`), key, decode(parts[2]));
  if (!ok) throw new Error("Invalid signature");
  if (payload.aud !== GOOGLE_CLIENT_ID) throw new Error("Wrong audience");
  if (!["accounts.google.com", "https://accounts.google.com"].includes(payload.iss)) throw new Error("Wrong issuer");
  if (!payload.exp || payload.exp * 1000 < Date.now()) throw new Error("Token expired");
  return {
    email: String(payload.email || ""),
    name: String(payload.name || payload.email || "Guest"),
    picture: String(payload.picture || ""),
  };
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > 16 * 1024 * 1024) {
        reject(new Error("request body is too large"));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

const server = http.createServer(async (request, response) => {
  cors(response);
  try {
    const url = new URL(request.url, `http://localhost:${PORT}`);
    if (request.method === "OPTIONS") {
      response.writeHead(204);
      response.end();
      return;
    }
    if (request.method === "GET" && url.pathname === "/config") {
      sendJson(response, 200, { googleClientId: GOOGLE_CLIENT_ID, auth: GOOGLE_CLIENT_ID ? "google" : RELAY_TOKEN ? "token" : "open" });
      return;
    }
    if (request.method === "GET" && url.pathname === "/health") {
      sendJson(response, 200, { ok: true });
      return;
    }
    if (request.method === "POST" && url.pathname === "/auth/google") {
      const body = JSON.parse((await readBody(request)) || "{}");
      const profile = await verifyGoogleToken(body.idToken);
      const token = crypto.randomBytes(24).toString("hex");
      sessions.set(token, profile);
      sendJson(response, 200, { token, profile });
      return;
    }
    if (!authorized(request, url)) {
      sendJson(response, 401, { error: "Sign-in required" });
      return;
    }
    if (request.method === "GET" && url.pathname === "/events") {
      const boardId = String(url.searchParams.get("board") || "");
      const tab = String(url.searchParams.get("tab") || "").slice(0, 80);
      if (!tab) {
        sendJson(response, 400, { error: "tab required" });
        return;
      }
      response.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
      });
      response.write("retry: 1500\n\n");
      const client = { response, tab };
      if (!boardId) {
        // Lobby: no board room yet, but hear about every board snapshot so a shared board can be
        // downloaded on first open.
        lobbyClients.add(client);
        writeEvent(client, "ready", { tab });
        for (const [roomId, room] of rooms) {
          if (room.board) writeEvent(client, "board", { boardId: roomId, updatedAt: room.board.updatedAt });
        }
        const recentChat = [];
        for (const room of rooms.values()) {
          if (Array.isArray(room.chat)) recentChat.push(...room.chat);
        }
        recentChat.sort((a, b) => (Number(a.ts) || 0) - (Number(b.ts) || 0));
        for (const msg of recentChat.slice(-100)) writeEvent(client, "chat", msg);
        const lobbyHeartbeat = setInterval(() => {
          try { response.write(": heartbeat\n\n"); } catch { lobbyClients.delete(client); }
        }, 20_000);
        lobbyHeartbeat.unref?.();
        request.on("close", () => {
          clearInterval(lobbyHeartbeat);
          lobbyClients.delete(client);
        });
        return;
      }
      const room = roomFor(boardId);
      room.clients.add(client);
      writeEvent(client, "ready", { tab });
      for (const data of room.presence.values()) writeEvent(client, "presence", data);
      if (room.board) writeEvent(client, "board", { boardId, updatedAt: room.board.updatedAt });
      if (Array.isArray(room.chat)) {
        for (const msg of room.chat) writeEvent(client, "chat", msg);
      }
      const heartbeat = setInterval(() => {
        try { response.write(": heartbeat\n\n"); } catch { room.clients.delete(client); }
      }, 20_000);
      heartbeat.unref?.();
      request.on("close", () => {
        clearInterval(heartbeat);
        room.clients.delete(client);
        const known = room.presence.get(tab);
        if (known && ![...room.clients].some((other) => other.tab === tab)) {
          room.presence.delete(tab);
          const leave = { tab, boardId, left: true };
          broadcast(room, tab, "presence", leave);
          broadcastLobby("presence", leave, tab);
        }
      });
      return;
    }
    if (request.method === "POST" && url.pathname === "/presence") {
      const body = JSON.parse((await readBody(request)) || "{}");
      const tab = String(request.headers["x-khaoyu-tab"] || body.tab || "").slice(0, 80);
      const boardId = String(body.boardId || "").slice(0, 80);
      if (!tab || !boardId) {
        sendJson(response, 400, { error: "tab and boardId required" });
        return;
      }
      const room = roomFor(boardId);
      if (body.left) {
        room.presence.delete(tab);
        const leave = { tab, boardId, left: true };
        broadcast(room, tab, "presence", leave);
        broadcastLobby("presence", leave, tab);
      } else {
        const x = Number(body.x);
        const y = Number(body.y);
        if (!Number.isFinite(x) || !Number.isFinite(y)) {
          sendJson(response, 400, { error: "finite x and y required" });
          return;
        }
        const avatar =
          typeof body.avatar === "string" && body.avatar.startsWith("data:image/") && body.avatar.length <= 20000
            ? body.avatar
            : "";
        const data = {
          tab,
          boardId,
          name: String(body.name || "Guest").slice(0, 40),
          color: /^#[0-9a-f]{6}$/i.test(String(body.color || "")) ? String(body.color) : "#5B6BD6",
          avatar,
          x,
          y,
        };
        room.presence.set(tab, data);
        broadcast(room, tab, "presence", data);
        broadcastLobby("presence", data, tab);
      }
      sendJson(response, 200, { ok: true });
      return;
    }
    if (request.method === "POST" && url.pathname === "/board") {
      const body = JSON.parse((await readBody(request)) || "{}");
      const tab = String(request.headers["x-khaoyu-tab"] || body.tab || "").slice(0, 80);
      const boardId = String(body.boardId || "").slice(0, 80);
      const updatedAt = Number(body.updatedAt) || 0;
      if (!boardId || !body.data || typeof body.data !== "object") {
        sendJson(response, 400, { error: "boardId and board data required" });
        return;
      }
      const room = roomFor(boardId);
      if (!room.board || updatedAt > room.board.updatedAt) {
        room.board = { updatedAt, data: body.data };
        schedulePersist();
        broadcast(room, tab, "board", { boardId, updatedAt });
        broadcastLobby("board", { boardId, updatedAt }, tab);
      }
      sendJson(response, 200, { ok: true });
      return;
    }
    if (request.method === "POST" && url.pathname === "/board-delete") {
      const body = JSON.parse((await readBody(request)) || "{}");
      const tab = String(request.headers["x-khaoyu-tab"] || body.tab || "").slice(0, 80);
      const boardId = String(body.boardId || "").slice(0, 80);
      if (!boardId) {
        sendJson(response, 400, { error: "boardId required" });
        return;
      }
      const room = rooms.get(boardId);
      if (room) room.board = null;
      schedulePersist();
      const removed = { boardId, removed: true };
      if (room) broadcast(room, tab, "board", removed);
      broadcastLobby("board", removed, tab);
      sendJson(response, 200, { ok: true });
      return;
    }
    if (request.method === "POST" && url.pathname === "/chat") {
      const body = JSON.parse((await readBody(request)) || "{}");
      const tab = String(request.headers["x-khaoyu-tab"] || body.tab || "").slice(0, 80);
      const boardId = String(body.boardId || "").slice(0, 80);
      if (!boardId || typeof body.text !== "string" || !body.text) {
        sendJson(response, 400, { error: "boardId and text required" });
        return;
      }
      const text = body.text.slice(0, 500);
      if (!text) {
        sendJson(response, 400, { error: "boardId and text required" });
        return;
      }
      const parsedTs = Number(body.ts);
      const ts = body.ts !== undefined && body.ts !== null && body.ts !== "" && Number.isFinite(parsedTs) ? parsedTs : Date.now();
      const msg = {
        tab,
        boardId,
        name: String(body.name || "Guest").slice(0, 40),
        color: /^#[0-9a-f]{6}$/i.test(String(body.color || "")) ? String(body.color) : "#5B6BD6",
        text,
        ts,
        id: typeof body.id === "string" && body.id ? body.id : `${tab}-${ts}`,
      };
      const room = roomFor(boardId);
      if (!Array.isArray(room.chat)) room.chat = [];
      room.chat.push(msg);
      if (room.chat.length > 50) room.chat.splice(0, room.chat.length - 50);
      schedulePersist();
      broadcast(room, tab, "chat", msg);
      broadcastLobby("chat", msg, tab);
      sendJson(response, 200, { ok: true });
      return;
    }
    const boardMatch = url.pathname.match(/^\/board\/(.+)$/);
    if (request.method === "GET" && boardMatch) {
      const room = rooms.get(decodeURIComponent(boardMatch[1]));
      if (!room?.board) {
        sendJson(response, 404, { error: "No shared snapshot yet" });
        return;
      }
      sendJson(response, 200, { boardId: decodeURIComponent(boardMatch[1]), updatedAt: room.board.updatedAt, data: room.board.data });
      return;
    }
    sendJson(response, 404, { error: "not found" });
  } catch (error) {
    if (!response.headersSent) sendJson(response, 500, { error: String(error?.message || error) });
    else response.end();
  }
});

// Forget idle rooms so a long-running relay does not grow without bound. Rooms holding a
// board snapshot or chat history are kept, so sweeping never drops persisted data from memory.
setInterval(() => {
  const now = Date.now();
  for (const [boardId, room] of rooms) {
    if (!room.clients.size && !room.board && !(Array.isArray(room.chat) && room.chat.length) && now - room.lastSeen > 3600_000) rooms.delete(boardId);
  }
}, 600_000).unref?.();

server.listen(PORT, () => {
  console.log(`Khaoyu Note live relay on port ${PORT} (google=${GOOGLE_CLIENT_ID ? "on" : "off"}, token=${RELAY_TOKEN ? "on" : "off"})`);
});
