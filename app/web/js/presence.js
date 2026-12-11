// Live presence for shared boards: remote cursors with profile name and color. Two transports:
// the web host relays cursor positions over its SSE stream (POST /api/presence), and a
// BroadcastChannel covers windows on this machine (desktop/preview). Cursor positions are world
// coordinates, throttled, and expire after a few seconds without an update.
import * as bridge from "./bridge.js";
import { authState, subscribeAuth } from "./auth.js";
import { icon } from "./icons.js";
import { notify, refreshBoards, state, subscribe } from "./store.js";

const PALETTE = ["#D64545", "#E08A00", "#2F8F46", "#2B6CB0", "#7B4FB0", "#0E7C7B", "#C2497A", "#5B6BD6"];
const CURSOR_TTL_MS = 5000;
const SEND_INTERVAL_MS = 50;
const CHANNEL_NAME = "khaoyu-presence";

let clientId = "";
let layer = null;
let channel = null;
let relayEvents = null;
let relayAuthMode = "unknown";
let webEvents = null;
let wantedBoardId = "";
const bootstrapAttempted = new Set();
let boardTimer = 0;
let lastSentAt = 0;
let pendingTimer = 0;
let pendingPoint = null;
const remotes = new Map();

function hashOf(text) {
  let hash = 0;
  for (let i = 0; i < text.length; i += 1) hash = (hash * 31 + text.charCodeAt(i)) >>> 0;
  return hash;
}

function localProfile() {
  try {
    return JSON.parse(localStorage.getItem("ky.settings") || "{}").profile || {};
  } catch {
    return {};
  }
}

function relayUrl() {
  try {
    const value = JSON.parse(localStorage.getItem("ky.settings") || "{}").syncUrl || "";
    return String(value).trim().replace(/\/+$/, "");
  } catch {
    return "";
  }
}

function relayToken() {
  try {
    return localStorage.getItem("ky.relayToken") || "";
  } catch {
    return "";
  }
}

function relayHeaders(extra = {}) {
  const token = relayToken();
  return {
    "content-type": "application/json",
    "x-khaoyu-tab": clientId,
    ...(token ? { authorization: `Bearer ${token}` } : {}),
    ...extra,
  };
}

function selfIdentity() {
  const profile = localProfile();
  const name = String(profile.name || "").trim() || "Guest";
  const color = /^#[0-9a-f]{6}$/i.test(profile.color || "")
    ? profile.color
    : PALETTE[hashOf(clientId) % PALETTE.length];
  return { name, color };
}

function safeColor(value) {
  return /^#[0-9a-f]{6}$/i.test(value || "") ? value : PALETTE[hashOf(String(value || "")) % PALETTE.length];
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"]/g, (char) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[char]
  );
}

function viewportRect() {
  return document.getElementById("viewport")?.getBoundingClientRect() || null;
}

function worldOfClient(clientX, clientY) {
  const rect = viewportRect();
  if (!rect) return null;
  const zoom = state.view.zoom || 1;
  return {
    x: (clientX - rect.left - state.view.x) / zoom,
    y: (clientY - rect.top - state.view.y) / zoom,
  };
}

function positionRemote(entry) {
  const { el, boardId } = entry;
  if (!state.board || boardId !== state.board.id) {
    el.hidden = true;
    return;
  }
  el.hidden = false;
  const zoom = state.view.zoom || 1;
  el.style.transform = `translate(${state.view.x + entry.x * zoom}px, ${state.view.y + entry.y * zoom}px)`;
}

function removeRemote(id) {
  const entry = remotes.get(id);
  if (!entry) return;
  entry.el.remove();
  remotes.delete(id);
}

function upsertRemote(data) {
  if (!data || typeof data !== "object") return;
  const id = String(data.tab || "");
  if (!id || id === clientId) return;
  if (data.left) {
    removeRemote(id);
    return;
  }
  const x = Number(data.x);
  const y = Number(data.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return;
  if (data.boardId && state.board && data.boardId !== state.board.id) {
    removeRemote(id);
    return;
  }
  const color = safeColor(data.color);
  let entry = remotes.get(id);
  if (!entry) {
    if (!layer) return;
    const el = document.createElement("div");
    el.className = "mn-remote-cursor";
    el.dataset.tab = id;
    layer.append(el);
    entry = { el, boardId: "", x: 0, y: 0, updatedAt: 0 };
    remotes.set(id, entry);
  }
  entry.boardId = String(data.boardId || "");
  entry.x = x;
  entry.y = y;
  entry.updatedAt = Date.now();
  const name = String(data.name || "Guest").slice(0, 40);
  entry.el.innerHTML = `<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M5 3 L19 12 L12 13.5 L15 21 L12.4 22 L9.7 14.9 L6 18.2 Z" fill="${color}" stroke="#fff" stroke-width="1.2"/></svg><span class="mn-remote-cursor-name" style="background:${color}">${escapeHtml(name)}</span>`;
  positionRemote(entry);
}

function pruneRemotes() {
  const now = Date.now();
  for (const [id, entry] of remotes) {
    if (now - entry.updatedAt > CURSOR_TTL_MS) removeRemote(id);
  }
}

function transportSend(data) {
  try {
    channel?.postMessage(data);
  } catch {
    /* channel closed */
  }
  const relay = relayUrl();
  if (relay) {
    if (relayAuthMode === "required" && !relayToken()) return;
    fetch(`${relay}/presence`, {
      method: "POST",
      headers: relayHeaders(),
      body: JSON.stringify(data),
      keepalive: true,
    }).catch(() => {});
    return;
  }
  if (bridge.hasWeb && webPresenceReady()) {
    fetch("/api/presence", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-khaoyu-tab": clientId,
        ...(document.cookie.match(/khaoyu_local_csrf=([^;]+)/)
          ? { "x-khaoyu-csrf": document.cookie.match(/khaoyu_local_csrf=([^;]+)/)[1] }
          : {}),
      },
      body: JSON.stringify(data),
      keepalive: true,
    }).catch(() => {});
  }
}

function flushPending() {
  pendingTimer = 0;
  if (!pendingPoint || !state.board) return;
  const { name, color } = selfIdentity();
  lastSentAt = Date.now();
  transportSend({
    tab: clientId,
    boardId: state.board.id,
    name,
    color,
    x: pendingPoint.x,
    y: pendingPoint.y,
  });
}

function queueCursorSend(point) {
  pendingPoint = point;
  const wait = SEND_INTERVAL_MS - (Date.now() - lastSentAt);
  if (wait <= 0) {
    flushPending();
  } else if (!pendingTimer) {
    pendingTimer = window.setTimeout(flushPending, wait);
  }
}

function onPointerMove(event) {
  if (!state.board) return;
  const rect = viewportRect();
  if (!rect) return;
  if (
    event.clientX < rect.left ||
    event.clientX > rect.right ||
    event.clientY < rect.top ||
    event.clientY > rect.bottom
  ) {
    return;
  }
  const point = worldOfClient(event.clientX, event.clientY);
  if (point) queueCursorSend(point);
}

function sendLeave() {
  if (!state.board) return;
  transportSend({ tab: clientId, boardId: state.board.id, left: true });
}

// Board snapshots ride the relay too: sends are throttled, receives apply only when newer and
// never while this window is mid-edit (the next local save then wins, by its newer timestamp).
function queueBoardSnapshot() {
  if (!relayUrl() || !state.board || state.editing) return;
  if (boardTimer) return;
  boardTimer = window.setTimeout(() => {
    boardTimer = 0;
    const relay = relayUrl();
    if (!relay || !state.board || state.editing) return;
    if (relayAuthMode === "required" && !relayToken()) return;
    fetch(`${relay}/board`, {
      method: "POST",
      headers: relayHeaders(),
      body: JSON.stringify({
        tab: clientId,
        boardId: state.board.id,
        updatedAt: Date.now(),
        data: state.board,
      }),
      keepalive: true,
    }).catch(() => {});
  }, 1500);
}

async function onRelayBoard(event) {
  try {
    const data = JSON.parse(event.data);
    const relay = relayUrl();
    if (!relay || !data.boardId) return;
    if (!state.board || data.boardId !== state.board.id) {
      // A board this device does not have yet (or is not viewing): download it from the relay so
      // a shared link works for friends on their own machines, then open it if it was wanted.
      void bootstrapBoard(data.boardId);
      return;
    }
    if (state.editing) return;
    if (Number(data.updatedAt) <= (Number(state.board.updatedAt) || 0)) return;
    const response = await fetch(`${relay}/board/${encodeURIComponent(data.boardId)}`, {
      headers: relayHeaders(),
    });
    if (!response.ok) return;
    const snapshot = await response.json();
    if (!snapshot.data || state.editing || !state.board || snapshot.data.id !== state.board.id) return;
    if (Number(snapshot.updatedAt) <= (Number(state.board.updatedAt) || 0)) return;
    state.board = snapshot.data;
    notify("board");
  } catch {
    /* relay unreachable; local editing continues */
  }
}

// Download a shared board snapshot into the local database. Runs once per board per session;
// a failed fetch clears the attempt so a later event can retry.
async function bootstrapBoard(boardId) {
  const relay = relayUrl();
  if (!relay || !boardId || bootstrapAttempted.has(boardId)) return;
  bootstrapAttempted.add(boardId);
  try {
    const exists = (state.boards || []).some((entry) => entry.id === boardId);
    if (!exists) {
      const response = await fetch(`${relay}/board/${encodeURIComponent(boardId)}`, {
        headers: relayHeaders(),
      });
      if (!response.ok) throw new Error("no snapshot");
      const snapshot = await response.json();
      if (!snapshot.data?.id) throw new Error("bad snapshot");
      await bridge.saveBoard(snapshot.data.id, JSON.stringify(snapshot.data), null);
      await refreshBoards();
      window.dispatchEvent(
        new CustomEvent("mn:toast", {
          detail: { message: "Shared board downloaded from the live relay" },
        })
      );
    }
    if (boardId === wantedBoardId) {
      window.dispatchEvent(new CustomEvent("mn:deep-link", { detail: { boardId } }));
    }
  } catch {
    bootstrapAttempted.delete(boardId);
  }
}

async function relayConnect() {
  const relay = relayUrl();
  if (relayEvents || !relay) return;
  try {
    const config = await (await fetch(`${relay}/config`)).json();
    relayAuthMode = config.auth === "open" ? "open" : "required";
  } catch {
    relayAuthMode = "open";
  }
  if (relayAuthMode === "required" && !relayToken()) return;
  if (relayEvents || relayUrl() !== relay) return;
  try {
    const token = relayToken();
    const url = `${relay}/events?tab=${encodeURIComponent(clientId)}${token ? `&token=${encodeURIComponent(token)}` : ""}`;
    relayEvents = new EventSource(url);
    relayEvents.addEventListener("presence", (event) => {
      try {
        upsertRemote(JSON.parse(event.data));
      } catch {
        /* malformed presence payload */
      }
    });
    relayEvents.addEventListener("board", onRelayBoard);
  } catch {
    relayEvents = null;
  }
}

function reconnectRelay() {
  try {
    relayEvents?.close();
  } catch {
    /* already closed */
  }
  relayEvents = null;
  relayConnect();
}

function shareBoard() {
  if (!state.board) return;
  const url = new URL(window.location.href);
  url.searchParams.set("board", state.board.id);
  const schemeLink = relayUrl() && !bridge.hasWeb;
  const text = schemeLink ? `khaoyunote://open?board=${state.board.id}` : url.toString();
  const done = () =>
    window.dispatchEvent(
      new CustomEvent("mn:toast", {
        detail: {
          message: schemeLink
            ? "Board link copied — friends with Khaoyu installed open it anywhere the relay runs"
            : relayUrl()
              ? "Board link copied — friends can open it from anywhere while your relay runs"
              : bridge.hasWeb
                ? "Board link copied — anyone with the link can open this board while the web host runs"
                : "Board link copied — friends need the web host (npm run web) or a live relay to open it",
        },
      })
    );
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(text).then(done).catch(done);
  } else {
    done();
  }
}

// The web host event stream needs a session; opening it signed-out earns a 401 and the browser
// closes the stream for good, so connect only once auth has loaded with a signed-in user and
// reconnect on sign-in.
function webPresenceReady() {
  if (!bridge.hasWeb) return false;
  const auth = authState();
  return Boolean(auth.ready) && Boolean(auth.user);
}

function connectWebEvents() {
  if (webEvents || !webPresenceReady()) return;
  try {
    webEvents = new EventSource(`/api/events?tab=${encodeURIComponent(clientId)}`);
    webEvents.addEventListener("presence", (event) => {
      try {
        upsertRemote(JSON.parse(event.data));
      } catch {
        /* malformed presence payload */
      }
    });
    webEvents.addEventListener("error", () => {
      if (webEvents?.readyState === EventSource.CLOSED) webEvents = null;
    });
  } catch {
    webEvents = null;
  }
}

function closeWebEvents() {
  try {
    webEvents?.close();
  } catch {
    /* already closed */
  }
  webEvents = null;
}

export function initPresence() {
  if (layer) return;
  try {
    clientId =
      window.__KHAOYU_TAB__ ||
      sessionStorage.getItem("mn.webTab") ||
      crypto.randomUUID();
  } catch {
    clientId = `tab-${Math.random().toString(36).slice(2)}`;
  }

  try {
    wantedBoardId = new URLSearchParams(window.location.search).get("board") || "";
  } catch {
    wantedBoardId = "";
  }
  // A shared link for a board this device has never seen: download it from the relay first,
  // then the normal deep-link handler opens it.
  window.addEventListener("mn:deep-link", (event) => {
    const boardId = String(event.detail?.boardId || "");
    if (!boardId) return;
    wantedBoardId = boardId;
    if (!(state.boards || []).some((entry) => entry.id === boardId)) void bootstrapBoard(boardId);
  });

  const viewport = document.getElementById("viewport");
  if (viewport) {
    layer = document.createElement("div");
    layer.className = "mn-presence-layer";
    viewport.append(layer);
  }

  try {
    channel = new BroadcastChannel(CHANNEL_NAME);
    channel.onmessage = (event) => upsertRemote(event.data);
  } catch {
    channel = null;
  }

  if (bridge.hasWeb) {
    connectWebEvents();
    subscribeAuth(() => {
      if (webPresenceReady()) connectWebEvents();
      else closeWebEvents();
    });
  }

  window.addEventListener("pointermove", onPointerMove, { passive: true });
  window.addEventListener("beforeunload", sendLeave);
  subscribe((kind) => {
    if (kind === "view" || kind === "board" || kind === "geometry") {
      for (const entry of remotes.values()) positionRemote(entry);
    }
    if (kind === "save") queueBoardSnapshot();
  });
  window.addEventListener("mn:settings-changed", reconnectRelay);
  window.setInterval(pruneRemotes, 1000);

  const shareButton = document.getElementById("share-btn");
  if (shareButton) {
    shareButton.innerHTML = icon("share", 16);
    shareButton.addEventListener("click", shareBoard);
  }

  relayConnect();
}
