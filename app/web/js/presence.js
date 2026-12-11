// Live presence for shared boards: remote cursors with profile name and color. Two transports:
// the web host relays cursor positions over its SSE stream (POST /api/presence), and a
// BroadcastChannel covers windows on this machine (desktop/preview). Cursor positions are world
// coordinates, throttled, and expire after a few seconds without an update.
import * as bridge from "./bridge.js";
import { icon } from "./icons.js";
import { state, subscribe } from "./store.js";

const PALETTE = ["#D64545", "#E08A00", "#2F8F46", "#2B6CB0", "#7B4FB0", "#0E7C7B", "#C2497A", "#5B6BD6"];
const CURSOR_TTL_MS = 5000;
const SEND_INTERVAL_MS = 50;
const CHANNEL_NAME = "khaoyu-presence";

let clientId = "";
let layer = null;
let channel = null;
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
  if (bridge.hasWeb) {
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

function shareBoard() {
  if (!state.board) return;
  const url = new URL(window.location.href);
  url.searchParams.set("board", state.board.id);
  const text = url.toString();
  const done = () =>
    window.dispatchEvent(
      new CustomEvent("mn:toast", {
        detail: {
          message: bridge.hasWeb
            ? "Board link copied — anyone with the link can open this board while the web host runs"
            : "Board link copied — friends need the web host (npm run web) to open it",
        },
      })
    );
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(text).then(done).catch(done);
  } else {
    done();
  }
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
    try {
      const events = new EventSource(`/api/events?tab=${encodeURIComponent(clientId)}`);
      events.addEventListener("presence", (event) => {
        try {
          upsertRemote(JSON.parse(event.data));
        } catch {
          /* malformed presence payload */
        }
      });
    } catch {
      /* SSE unavailable; BroadcastChannel still covers this machine */
    }
  }

  window.addEventListener("pointermove", onPointerMove, { passive: true });
  window.addEventListener("beforeunload", sendLeave);
  subscribe((kind) => {
    if (kind === "view" || kind === "board" || kind === "geometry") {
      for (const entry of remotes.values()) positionRemote(entry);
    }
  });
  window.setInterval(pruneRemotes, 1000);

  const shareButton = document.getElementById("share-btn");
  if (shareButton) {
    shareButton.innerHTML = icon("share", 16);
    shareButton.addEventListener("click", shareBoard);
  }
}
