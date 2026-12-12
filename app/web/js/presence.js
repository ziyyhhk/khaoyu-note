// Live presence for shared boards: remote cursors with profile name and color. Two transports:
// the web host relays cursor positions over its SSE stream (POST /api/presence), and a
// BroadcastChannel covers windows on this machine (desktop/preview). Cursor positions are world
// coordinates, throttled, and expire after a few seconds without an update.
import * as bridge from "./bridge.js";
import { authState, subscribeAuth } from "./auth.js";
import { icon } from "./icons.js";
import { firstOpenableBoard, notify, openBoard, refreshBoards, state, subscribe } from "./store.js";

const PALETTE = ["#D64545", "#E08A00", "#2F8F46", "#2B6CB0", "#7B4FB0", "#0E7C7B", "#C2497A", "#5B6BD6"];
const CURSOR_TTL_MS = 6000;
const MEMBER_TTL_MS = 30000;
const HEARTBEAT_MS = 2000;
const SEND_INTERVAL_MS = 50;
const CHANNEL_NAME = "khaoyu-presence";
const SHARED_BOARDS_KEY = "ky.sharedBoards";

let clientId = "";
let layer = null;
let channel = null;
let relayEvents = null;
let relayAuthMode = "unknown";
let webEvents = null;
let wantedBoardId = "";
const bootstrapAttempted = new Set();
const bootstrapNoRelayNotified = new Set();
const bootstrapFailureNotified = new Set();
let bootstrapRetryTimer = 0;
const BOOTSTRAP_RETRY_MS = 5000;
let pendingRemote = null;
let boardTimer = 0;
let lastSentAt = 0;
let pendingTimer = 0;
let pendingPoint = null;
let lastSentPoint = null;
let selfAvatarData = "";
let knownBoardIds = new Set();
const remotes = new Map();
let shareMenu = null;
let shareMenuButton = null;
let presencePanelEl = null;
let presenceBodyEl = null;
let presenceToggleEl = null;
let presenceCountEl = null;
let membersEl = null;
let messagesEl = null;
let chatFormEl = null;
let chatInputEl = null;
let membersSignature = "";
const chatSeen = new Set();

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

function loadSharedBoards() {
  try {
    const parsed = JSON.parse(localStorage.getItem(SHARED_BOARDS_KEY) || "[]");
    return new Set(Array.isArray(parsed) ? parsed.filter(Boolean).map(String) : []);
  } catch {
    return new Set();
  }
}

function saveSharedBoards(shared) {
  try {
    localStorage.setItem(SHARED_BOARDS_KEY, JSON.stringify([...shared]));
  } catch {
    /* storage unavailable */
  }
}

function isSharedBoard(boardId) {
  return Boolean(boardId) && loadSharedBoards().has(String(boardId));
}

function addSharedBoard(boardId) {
  if (!boardId) return;
  const shared = loadSharedBoards();
  shared.add(String(boardId));
  saveSharedBoards(shared);
}

function removeSharedBoard(boardId) {
  if (!boardId) return;
  const shared = loadSharedBoards();
  if (shared.delete(String(boardId))) saveSharedBoards(shared);
}

function dispatchPresenceStatus(detail) {
  try {
    window.dispatchEvent(new CustomEvent("mn:presence-status", { detail }));
  } catch {
    /* status listeners are optional */
  }
}

function selfIdentity() {
  const profile = localProfile();
  const name = String(profile.name || "").trim() || "Guest";
  const color = /^#[0-9a-f]{6}$/i.test(profile.color || "")
    ? profile.color
    : PALETTE[hashOf(clientId) % PALETTE.length];
  const avatar = String(profile.avatar || "");
  return { name, color, avatar };
}

function validAvatarData(value) {
  return typeof value === "string" && value.startsWith("data:image/") && value.length <= 20000
    ? value
    : "";
}

async function refreshSelfAvatar() {
  const raw = String(localProfile().avatar || "");
  if (!raw) {
    selfAvatarData = "";
    return selfAvatarData;
  }
  selfAvatarData = "";
  try {
    const url = bridge.assetUrl(raw);
    if (!url) return selfAvatarData;
    const response = await fetch(url);
    if (!response.ok) return selfAvatarData;
    const blob = await response.blob();
    const objectUrl = URL.createObjectURL(blob);
    try {
      const img = await new Promise((resolve, reject) => {
        const image = new Image();
        image.onload = () => resolve(image);
        image.onerror = () => reject(new Error("avatar image failed to load"));
        image.src = objectUrl;
      });
      const width = img.naturalWidth || img.width || 0;
      const height = img.naturalHeight || img.height || 0;
      if (!width || !height) return selfAvatarData;
      const scale = Math.min(1, 48 / width, 48 / height);
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(width * scale));
      canvas.height = Math.max(1, Math.round(height * scale));
      const ctx = canvas.getContext("2d");
      if (!ctx) return selfAvatarData;
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      const dataUrl = canvas.toDataURL("image/jpeg", 0.8);
      if (dataUrl.length <= 20000) selfAvatarData = dataUrl;
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
  } catch {
    selfAvatarData = "";
  }
  return selfAvatarData;
}

function safeColor(value) {
  return /^#[0-9a-f]{6}$/i.test(value || "") ? value : PALETTE[hashOf(String(value || "")) % PALETTE.length];
}

function initialsFor(name) {
  const parts = String(name || "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (!parts.length) return "?";
  return parts
    .slice(0, 2)
    .map((part) => part[0].toUpperCase())
    .join("");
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
  if (
    !state.board ||
    boardId !== state.board.id ||
    !entry.cursorAt ||
    Date.now() - entry.cursorAt > CURSOR_TTL_MS
  ) {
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
  renderMembers();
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
  const hasCoords =
    data.x != null && data.y != null && Number.isFinite(x) && Number.isFinite(y);
  // Profile-only payloads carry no finite coordinates: they still create/update the member
  // entry below without touching its cursor position. Keep the entry even when the remote
  // is on another board: the member list shows everyone, while positionRemote hides their
  // cursor until both sides view the same board.
  let entry = remotes.get(id);
  const color = data.color ? safeColor(data.color) : entry?.color || safeColor(data.color);
  const name = data.name ? String(data.name).slice(0, 40) : entry?.name || "Guest";
  if (!entry) {
    if (!layer) return;
    const el = document.createElement("div");
    el.className = "mn-remote-cursor";
    el.dataset.tab = id;
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("width", "18");
    svg.setAttribute("height", "18");
    svg.setAttribute("aria-hidden", "true");
    const pathEl = document.createElementNS("http://www.w3.org/2000/svg", "path");
    pathEl.setAttribute("d", "M5 3 L19 12 L12 13.5 L15 21 L12.4 22 L9.7 14.9 L6 18.2 Z");
    pathEl.setAttribute("fill", color);
    pathEl.setAttribute("stroke", "#fff");
    pathEl.setAttribute("stroke-width", "1.2");
    svg.append(pathEl);
    const nameEl = document.createElement("span");
    nameEl.className = "mn-remote-cursor-name";
    nameEl.style.background = color;
    nameEl.textContent = name;
    el.append(svg, nameEl);
    el.hidden = true;
    layer.append(el);
    entry = {
      el,
      boardId: "",
      x: 0,
      y: 0,
      updatedAt: 0,
      cursorAt: 0,
      avatar: "",
      name,
      color,
      pathEl,
      nameEl,
    };
    remotes.set(id, entry);
  }
  if ("boardId" in data) entry.boardId = String(data.boardId || "");
  if (hasCoords && !data.heartbeat) {
    entry.x = x;
    entry.y = y;
    entry.cursorAt = Date.now();
  }
  entry.updatedAt = Date.now();
  if ("avatar" in data || data.profileOnly) entry.avatar = validAvatarData(data.avatar);
  if (entry.name !== name) {
    entry.name = name;
    entry.nameEl.textContent = name;
  }
  if (entry.color !== color) {
    entry.color = color;
    entry.pathEl.setAttribute("fill", color);
    entry.nameEl.style.background = color;
  }
  positionRemote(entry);
  renderMembers();
}

function pruneRemotes() {
  const now = Date.now();
  for (const [id, entry] of remotes) {
    if (now - entry.updatedAt > MEMBER_TTL_MS) removeRemote(id);
  }
  for (const entry of remotes.values()) positionRemote(entry);
  renderMembers();
}

function cursorIsStale(entry) {
  return !entry?.cursorAt || Date.now() - entry.cursorAt > CURSOR_TTL_MS;
}

function makeMemberRow(id, name, color, isSelf, avatarValue = "", isIdle = false) {
  const row = document.createElement("div");
  row.className = isSelf
    ? `mn-presence-member is-self${isIdle ? " is-idle" : ""}`
    : `mn-presence-member${isIdle ? " is-idle" : ""}`;
  row.dataset.tab = String(id || "");
  row.dataset.memberId = String(id || "");
  const avatar = document.createElement("span");
  avatar.className = "mn-presence-avatar";
  avatar.style.background = safeColor(color);
  const avatarText = String(avatarValue || "");
  const avatarUrl = avatarText.startsWith("data:image/")
    ? avatarText
    : isSelf && avatarText
      ? bridge.assetUrl(avatarText)
      : "";
  if (avatarUrl) {
    const img = document.createElement("img");
    img.src = avatarUrl;
    img.alt = "";
    img.setAttribute("aria-hidden", "true");
    img.style.width = "100%";
    img.style.height = "100%";
    img.style.borderRadius = "50%";
    img.style.objectFit = "cover";
    img.style.display = "block";
    avatar.append(img);
  } else {
    avatar.textContent = initialsFor(name);
  }
  const nameEl = document.createElement("span");
  nameEl.className = "mn-presence-name";
  nameEl.textContent = isSelf ? `${name} (You)` : name;
  const dot = document.createElement("span");
  dot.className = "mn-presence-dot";
  dot.style.background = safeColor(color);
  row.append(avatar, nameEl, dot);
  return row;
}

function renderMembers() {
  if (!membersEl && !presenceCountEl) return;
  if (presenceCountEl) presenceCountEl.textContent = remotes.size ? String(remotes.size) : "";
  if (!membersEl) return;
  const self = selfIdentity();
  const signature = JSON.stringify([
    self.name,
    self.color,
    self.avatar,
    selfAvatarData,
    [...remotes.entries()].map(([id, entry]) => [
      id,
      entry.name,
      entry.color,
      entry.avatar || "",
      cursorIsStale(entry),
    ]),
  ]);
  if (signature === membersSignature && membersEl.childElementCount > 0) return;
  membersSignature = signature;
  membersEl.replaceChildren(
    makeMemberRow(clientId, self.name, self.color, true, selfAvatarData || self.avatar),
  );
  for (const [id, entry] of remotes) {
    membersEl.append(
      makeMemberRow(id, entry.name, entry.color, false, entry.avatar || "", cursorIsStale(entry)),
    );
  }
}

function scrollChatToBottom() {
  if (!messagesEl) return;
  messagesEl.scrollTop = messagesEl.scrollHeight;
}

function appendChat(msg, options = {}) {
  if (!msg || typeof msg !== "object" || !messagesEl) return false;
  if (msg.boardId && state.board && msg.boardId !== state.board.id) return false;
  const text = String(msg.text || "");
  if (!text.trim()) return false;
  const id = String(msg.id || "");
  if (id) {
    if (chatSeen.has(id)) return false;
    chatSeen.add(id);
    while (chatSeen.size > 200) {
      chatSeen.delete(chatSeen.values().next().value);
    }
  }
  const mine = Boolean(options?.mine) || msg.tab === clientId || msg.clientId === clientId;
  if (!mine && presenceBodyEl?.hidden) {
    presenceBodyEl.hidden = false;
    presenceToggleEl?.setAttribute("aria-expanded", "true");
  }
  const name = String(msg.name || "Guest").trim().slice(0, 40) || "Guest";
  const nearBottom =
    messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight <= 80;
  const item = document.createElement("div");
  item.className = mine ? "mn-chat-message is-mine" : "mn-chat-message";
  item.dataset.chatMessage = "";
  item.dataset.authorId = String(msg.tab || msg.clientId || "");
  const avatar = document.createElement("span");
  avatar.className = "mn-chat-avatar";
  avatar.style.background = safeColor(msg.color);
  avatar.textContent = initialsFor(name);
  const content = document.createElement("div");
  content.className = "mn-chat-content";
  const author = document.createElement("span");
  author.className = "mn-chat-author";
  author.textContent = mine ? "You" : name;
  const textEl = document.createElement("span");
  textEl.className = "mn-chat-text";
  textEl.textContent = text;
  content.append(author, textEl);
  item.append(avatar, content);
  messagesEl.append(item);
  while (messagesEl.childElementCount > 100) {
    messagesEl.firstElementChild?.remove();
  }
  if (mine || nearBottom) scrollChatToBottom();
  return true;
}

function handleChatData(data) {
  if (!data || typeof data !== "object") return;
  if (data.tab && data.tab === clientId) return;
  if (data.clientId && data.clientId === clientId) return;
  if (data.boardId && state.board && data.boardId !== state.board.id) return;
  appendChat(data);
}

function transportChat(msg) {
  try {
    channel?.postMessage(msg);
  } catch {
    /* channel closed */
  }
  const relay = relayUrl();
  if (relay) {
    if (relayAuthMode === "required" && !relayToken()) return;
    try {
      fetch(`${relay}/chat`, {
        method: "POST",
        headers: relayHeaders(),
        body: JSON.stringify(msg),
        keepalive: true,
      }).catch(() => {});
    } catch {
      /* relay unreachable */
    }
    return;
  }
  if (bridge.hasWeb && webPresenceReady()) {
    try {
      fetch("/api/chat", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-khaoyu-tab": clientId,
          ...(document.cookie.match(/khaoyu_local_csrf=([^;]+)/)
            ? { "x-khaoyu-csrf": document.cookie.match(/khaoyu_local_csrf=([^;]+)/)[1] }
            : {}),
        },
        body: JSON.stringify(msg),
        keepalive: true,
      }).catch(() => {});
    } catch {
      /* web host unreachable */
    }
  }
}

function onChatSubmit(event) {
  event.preventDefault();
  if (!chatInputEl || !state.board) return;
  const text = chatInputEl.value.trim().slice(0, 500);
  if (!text) return;
  const { name, color } = selfIdentity();
  const msg = {
    kind: "chat",
    id: `${clientId}-${Date.now()}`,
    tab: clientId,
    boardId: state.board.id,
    name,
    color,
    text,
    ts: Date.now(),
  };
  appendChat(msg, { mine: true });
  transportChat(msg);
  chatInputEl.value = "";
  scrollChatToBottom();
}

function createPresencePanel(viewport) {
  const panel = document.createElement("aside");
  panel.className = "mn-presence-panel";
  panel.dataset.presencePanel = "";
  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.className = "mn-presence-head";
  toggle.dataset.presenceToggle = "";
  toggle.setAttribute("aria-expanded", "false");
  const title = document.createElement("span");
  title.textContent = "Friends";
  const count = document.createElement("span");
  count.className = "mn-presence-count";
  count.dataset.presenceCount = "";
  count.textContent = "";
  toggle.append(title, count);
  const body = document.createElement("div");
  body.className = "mn-presence-body";
  body.hidden = true;
  const members = document.createElement("div");
  members.className = "mn-presence-members";
  members.dataset.presenceMembers = "";
  const messages = document.createElement("div");
  messages.className = "mn-chat-messages";
  messages.dataset.chatMessages = "";
  const form = document.createElement("form");
  form.className = "mn-chat-form";
  form.dataset.chatForm = "";
  const input = document.createElement("input");
  input.dataset.chatInput = "";
  input.placeholder = "Message your friends…";
  input.setAttribute("autocomplete", "off");
  const send = document.createElement("button");
  send.type = "submit";
  send.className = "mn-btn";
  send.dataset.chatSend = "";
  send.textContent = "Send";
  form.append(input, send);
  body.append(members, messages, form);
  panel.append(toggle, body);
  presencePanelEl = panel;
  presenceBodyEl = body;
  presenceToggleEl = toggle;
  presenceCountEl = count;
  membersEl = members;
  messagesEl = messages;
  chatFormEl = form;
  chatInputEl = input;
  membersSignature = "";
  toggle.addEventListener("click", () => {
    const expanded = toggle.getAttribute("aria-expanded") !== "true";
    toggle.setAttribute("aria-expanded", String(expanded));
    body.hidden = !expanded;
  });
  form.addEventListener("submit", onChatSubmit);
  viewport.append(panel);
  renderMembers();
}

function transportSendProfile(data) {
  try {
    channel?.postMessage({ ...data, kind: "profile" });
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

function announceProfile() {
  const { name, color } = selfIdentity();
  transportSendProfile({
    tab: clientId,
    boardId: state.board?.id || "",
    name,
    color,
    avatar: selfAvatarData || undefined,
    profileOnly: true,
  });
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

function flushPending(options = {}) {
  pendingTimer = 0;
  if (!pendingPoint || !state.board) return;
  const { name, color } = selfIdentity();
  lastSentPoint = { x: pendingPoint.x, y: pendingPoint.y };
  lastSentAt = Date.now();
  transportSend({
    tab: clientId,
    boardId: state.board.id,
    name,
    color,
    x: pendingPoint.x,
    y: pendingPoint.y,
    ...(options.heartbeat ? { heartbeat: true } : {}),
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
// A manual sync request passes allowWhileEditing so it publishes even mid-edit.
function publishBoardSnapshot(options = {}) {
  const allowWhileEditing = options === true || Boolean(options?.allowWhileEditing);
  const relay = relayUrl();
  if (!relay || !state.board) return false;
  if (!allowWhileEditing && state.editing) return false;
  if (relayAuthMode === "required" && !relayToken()) return false;
  const boardId = state.board.id;
  addSharedBoard(boardId);
  return fetch(`${relay}/board`, {
    method: "POST",
    headers: relayHeaders(),
    body: JSON.stringify({
      tab: clientId,
      boardId,
      updatedAt: Date.now(),
      data: state.board,
    }),
    keepalive: true,
  })
    .then(() => {
      try {
        window.dispatchEvent(new CustomEvent("mn:presence-synced", { detail: { boardId } }));
      } catch {
        /* sync listeners are optional */
      }
    })
    .catch(() => {});
}

function queueBoardSnapshot() {
  if (!relayUrl() || !state.board || state.editing) return;
  if (boardTimer) return;
  boardTimer = window.setTimeout(() => {
    boardTimer = 0;
    publishBoardSnapshot();
  }, 1500);
}

async function applyRelaySnapshot(boardId) {
  const relay = relayUrl();
  if (!relay || !boardId || !state.board || boardId !== state.board.id || state.editing) return false;
  try {
    const response = await fetch(`${relay}/board/${encodeURIComponent(boardId)}`, {
      headers: relayHeaders(),
    });
    if (!response.ok) return false;
    const snapshot = await response.json();
    if (!snapshot.data || state.editing || !state.board || snapshot.data.id !== state.board.id) return false;
    if (Number(snapshot.updatedAt) <= (Number(state.board.updatedAt) || 0)) return false;
    state.board = snapshot.data;
    notify("board");
    return true;
  } catch {
    return false;
  }
}

async function onRelayBoard(event) {
  try {
    const data = JSON.parse(event.data);
    const relay = relayUrl();
    if (!relay || !data.boardId) return;
    if (data.removed) {
      const boardId = String(data.boardId);
      if (!isSharedBoard(boardId)) return;
      removeSharedBoard(boardId);
      const wasCurrent = state.board?.id === boardId;
      const existsLocally =
        wasCurrent || (state.boards || []).some((entry) => entry.id === boardId);
      if (!existsLocally) return;
      try {
        await bridge.deleteBoard(boardId);
        await refreshBoards();
        if (wasCurrent) {
          const next = firstOpenableBoard();
          if (next) {
            await openBoard(next.id, { flush: false });
          } else {
            window.dispatchEvent(
              new CustomEvent("mn:toast", {
                detail: { message: "A shared board was deleted by its host" },
              }),
            );
          }
        } else {
          window.dispatchEvent(
            new CustomEvent("mn:toast", {
              detail: { message: "A shared board was deleted by its host" },
            }),
          );
        }
      } catch {
        /* deleting a removed shared board is best-effort */
      }
      return;
    }
    if (!state.board || data.boardId !== state.board.id) {
      // A board this device does not have yet (or is not viewing): download it from the relay so
      // a shared link works for friends on their own machines, then open it if it was wanted.
      void bootstrapBoard(data.boardId);
      return;
    }
    if (state.editing) {
      const updatedAt = Number(data.updatedAt) || 0;
      if (
        !pendingRemote ||
        pendingRemote.boardId !== data.boardId ||
        updatedAt >= (Number(pendingRemote.updatedAt) || 0)
      ) {
        pendingRemote = { boardId: data.boardId, updatedAt };
      }
      return;
    }
    if (Number(data.updatedAt) <= (Number(state.board.updatedAt) || 0)) return;
    await applyRelaySnapshot(data.boardId);
  } catch {
    /* relay unreachable; local editing continues */
  }
}

function notifyBootstrapFailure(boardId, kind, message) {
  const key = `${boardId}:${kind}`;
  if (bootstrapFailureNotified.has(key)) return;
  bootstrapFailureNotified.add(key);
  window.dispatchEvent(new CustomEvent("mn:toast", { detail: { message } }));
}

function stopBootstrapRetry() {
  if (!bootstrapRetryTimer) return;
  window.clearInterval(bootstrapRetryTimer);
  bootstrapRetryTimer = 0;
}

function startBootstrapRetry() {
  if (bootstrapRetryTimer) return;
  bootstrapRetryTimer = window.setInterval(() => {
    if (!wantedBoardId || (state.boards || []).some((entry) => entry.id === wantedBoardId)) {
      stopBootstrapRetry();
      return;
    }
    if (!relayUrl()) return;
    bootstrapWantedBoard();
  }, BOOTSTRAP_RETRY_MS);
}

function restartBootstrapRetry() {
  stopBootstrapRetry();
  startBootstrapRetry();
}

// Download a shared board snapshot into the local database. Runs once per board per session;
// a failed fetch clears the attempt so a later event (or the retry timer) can try again.
function bootstrapWantedBoard() {
  if (!wantedBoardId) return;
  if ((state.boards || []).some((entry) => entry.id === wantedBoardId)) return;
  void bootstrapBoard(wantedBoardId);
}

async function bootstrapBoard(boardId) {
  if (!boardId) return;
  if (boardId === wantedBoardId) startBootstrapRetry();
  if (bootstrapAttempted.has(boardId)) return;
  const relay = relayUrl();
  if (!relay) {
    if (!bootstrapNoRelayNotified.has(boardId)) {
      bootstrapNoRelayNotified.add(boardId);
      window.dispatchEvent(
        new CustomEvent("mn:toast", {
          detail: {
            message:
              "Set your live sync address in Settings > Account, then open the link again.",
          },
        })
      );
    }
    return;
  }
  const downloadMessage =
    "Could not download the shared board from the relay. Check the address and that the host is online, then open the link again.";
  bootstrapAttempted.add(boardId);
  try {
    const exists = (state.boards || []).some((entry) => entry.id === boardId);
    if (!exists) {
      let response;
      try {
        response = await fetch(`${relay}/board/${encodeURIComponent(boardId)}`, {
          headers: relayHeaders(),
        });
      } catch {
        notifyBootstrapFailure(boardId, "download", downloadMessage);
        throw new Error("download failed");
      }
      if (response.status === 404) {
        notifyBootstrapFailure(
          boardId,
          "not-found",
          "That board is not on the relay yet. Ask the host to open it and click Sync now, then open the link again."
        );
        throw new Error("no snapshot");
      }
      if (!response.ok) {
        notifyBootstrapFailure(boardId, "download", downloadMessage);
        throw new Error("no snapshot");
      }
      let snapshot;
      try {
        snapshot = await response.json();
      } catch {
        notifyBootstrapFailure(boardId, "download", downloadMessage);
        throw new Error("bad snapshot");
      }
      if (!snapshot.data?.id) {
        notifyBootstrapFailure(boardId, "download", downloadMessage);
        throw new Error("bad snapshot");
      }
      try {
        await bridge.saveBoard(snapshot.data.id, JSON.stringify(snapshot.data), null);
        addSharedBoard(boardId);
        await refreshBoards();
      } catch {
        notifyBootstrapFailure(
          boardId,
          "save",
          "Downloaded the shared board but could not save it locally."
        );
        throw new Error("save failed");
      }
      if ((state.boards || []).some((entry) => entry.id === boardId)) stopBootstrapRetry();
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
    if (boardId === wantedBoardId) startBootstrapRetry();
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
    relayEvents.addEventListener("open", () => {
      dispatchPresenceStatus({ mode: "relay", connected: true });
      announceProfile();
      bootstrapWantedBoard();
    });
    relayEvents.addEventListener("error", () => {
      dispatchPresenceStatus({ mode: "relay", connected: false });
    });
    relayEvents.addEventListener("presence", (event) => {
      try {
        upsertRemote(JSON.parse(event.data));
      } catch {
        /* malformed presence payload */
      }
    });
    relayEvents.addEventListener("board", onRelayBoard);
    relayEvents.addEventListener("chat", (event) => {
      try {
        handleChatData(JSON.parse(event.data));
      } catch {
        /* malformed chat payload */
      }
    });
    queueBoardSnapshot();
  } catch {
    relayEvents = null;
  }
}

function reconnectRelay() {
  pendingRemote = null;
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

function closeShareMenu() {
  if (!shareMenu) return;
  window.removeEventListener("keydown", onShareMenuKeyDown, true);
  window.removeEventListener("pointerdown", onShareMenuPointerDown, true);
  shareMenu.remove();
  shareMenu = null;
  if (shareMenuButton) {
    shareMenuButton.setAttribute("aria-expanded", "false");
    shareMenuButton = null;
  }
}

function onShareMenuKeyDown(event) {
  if (event.key !== "Escape") return;
  event.preventDefault();
  event.stopPropagation();
  const button = shareMenuButton;
  closeShareMenu();
  button?.focus();
}

function onShareMenuPointerDown(event) {
  if (!shareMenu) return;
  if (shareMenu.contains(event.target)) return;
  if (shareMenuButton && shareMenuButton.contains(event.target)) return;
  closeShareMenu();
}

function saveBoardFile() {
  if (!state.board) return;
  const title =
    String(state.board.title || "board")
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "-")
      .trim() || "board";
  const blob = new Blob([JSON.stringify(state.board)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `${title}.json`;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 2000);
}

function pickBoardFile() {
  const input = document.createElement("input");
  input.type = "file";
  input.accept = ".json,application/json";
  input.hidden = true;
  document.body.append(input);
  input.addEventListener("cancel", () => input.remove(), { once: true });
  input.addEventListener(
    "change",
    async () => {
      const file = input.files?.[0];
      input.remove();
      if (!file) return;
      try {
        const text = await file.text();
        const parsed = JSON.parse(text);
        if (
          !parsed ||
          typeof parsed !== "object" ||
          Array.isArray(parsed) ||
          typeof parsed.id !== "string" ||
          !parsed.id ||
          !Array.isArray(parsed.cards)
        ) {
          throw new Error("invalid board file");
        }
        await bridge.saveBoard(parsed.id, text, null);
        await refreshBoards();
        window.dispatchEvent(new CustomEvent("mn:deep-link", { detail: { boardId: parsed.id } }));
        window.dispatchEvent(new CustomEvent("mn:toast", { detail: { message: "Board file opened" } }));
      } catch {
        window.dispatchEvent(
          new CustomEvent("mn:toast", { detail: { message: "That file is not a Khaoyu board file" } })
        );
      }
    },
    { once: true }
  );
  input.click();
}

function shareMenuItem(label, onPick) {
  const item = document.createElement("button");
  item.type = "button";
  item.className = "mn-share-item";
  item.setAttribute("role", "menuitem");
  item.textContent = label;
  item.addEventListener("click", onPick);
  return item;
}

function openShareMenu(button) {
  closeShareMenu();
  const menu = document.createElement("div");
  menu.className = "mn-share-menu";
  menu.setAttribute("role", "menu");
  const rect = button.getBoundingClientRect();
  menu.style.position = "fixed";
  menu.style.left = `${Math.max(8, Math.min(rect.right - 220, window.innerWidth - 230))}px`;
  menu.append(
    shareMenuItem("Copy board link", () => {
      shareBoard();
      closeShareMenu();
    }),
    shareMenuItem("Save board file", () => {
      saveBoardFile();
      closeShareMenu();
    }),
    shareMenuItem("Open board file…", () => {
      closeShareMenu();
      pickBoardFile();
    })
  );
  document.body.append(menu);
  // Open below the button when there is room, otherwise above it.
  const menuHeight = menu.offsetHeight || 150;
  if (rect.bottom + 8 + menuHeight <= window.innerHeight - 8) {
    menu.style.top = `${rect.bottom + 8}px`;
  } else {
    menu.style.bottom = `${window.innerHeight - rect.top + 8}px`;
  }
  shareMenu = menu;
  shareMenuButton = button;
  button.setAttribute("aria-expanded", "true");
  window.addEventListener("keydown", onShareMenuKeyDown, true);
  window.addEventListener("pointerdown", onShareMenuPointerDown, true);
  menu.querySelector("button")?.focus();
}

function toggleShareMenu(button) {
  if (shareMenu) closeShareMenu();
  else openShareMenu(button);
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
    webEvents.addEventListener("open", () => {
      dispatchPresenceStatus({ mode: "web", connected: true });
      announceProfile();
      bootstrapWantedBoard();
    });
    webEvents.addEventListener("presence", (event) => {
      try {
        upsertRemote(JSON.parse(event.data));
      } catch {
        /* malformed presence payload */
      }
    });
    webEvents.addEventListener("chat", (event) => {
      try {
        handleChatData(JSON.parse(event.data));
      } catch {
        /* malformed chat payload */
      }
    });
    webEvents.addEventListener("error", () => {
      dispatchPresenceStatus({ mode: "web", connected: false });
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

  knownBoardIds = new Set((state.boards || []).map((entry) => entry.id).filter(Boolean));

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
    restartBootstrapRetry();
    if (!(state.boards || []).some((entry) => entry.id === boardId)) void bootstrapBoard(boardId);
  });
  window.addEventListener("mn:board-missing", (event) => {
    const boardId = String(event.detail?.boardId || "");
    if (!boardId) return;
    wantedBoardId = boardId;
    restartBootstrapRetry();
    if (!(state.boards || []).some((entry) => entry.id === boardId)) void bootstrapBoard(boardId);
  });
  // OS deep links arrive through Tauri, not the DOM listener above: record the wanted board
  // and download it from the relay when this device has never seen it.
  if (bridge.hasTauri && !bridge.hasWeb) {
    try {
      const listen = window.__TAURI__?.event?.listen;
      if (typeof listen === "function") {
        const listening = listen("mn:deep-link", (event) => {
          const boardId = String(event?.payload?.boardId || "");
          if (!boardId) return;
          wantedBoardId = boardId;
          restartBootstrapRetry();
          if (!(state.boards || []).some((entry) => entry.id === boardId)) void bootstrapBoard(boardId);
        });
        listening?.catch?.(() => {});
      }
    } catch {
      /* Tauri event listen is optional */
    }
  }
  if (bridge.hasTauri) {
    try {
      const pending = bridge.takePendingDeepLink();
      if (pending && typeof pending.then === "function") {
        pending
          .then((payload) => {
            const boardId = String(payload?.boardId || "");
            if (!boardId) return;
            wantedBoardId = boardId;
            restartBootstrapRetry();
            if (!(state.boards || []).some((entry) => entry.id === boardId)) void bootstrapBoard(boardId);
          })
          .catch(() => {});
      } else if (pending?.boardId) {
        wantedBoardId = String(pending.boardId);
        restartBootstrapRetry();
        if (!(state.boards || []).some((entry) => entry.id === wantedBoardId)) {
          void bootstrapBoard(wantedBoardId);
        }
      }
    } catch {
      /* pending deep link is optional */
    }
  }

  const viewport = document.getElementById("viewport");
  if (viewport) {
    layer = document.createElement("div");
    layer.className = "mn-presence-layer";
    viewport.append(layer);
    createPresencePanel(viewport);
  }

  try {
    channel = new BroadcastChannel(CHANNEL_NAME);
    channel.onmessage = (event) => {
      const data = event.data;
      if (data?.kind === "chat") {
        handleChatData(data);
        return;
      }
      upsertRemote(data);
    };
  } catch {
    channel = null;
  }
  void refreshSelfAvatar().then(() => {
    announceProfile();
    renderMembers();
  });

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
    if (kind === "boards" || kind === "board") {
      const currentIds = new Set((state.boards || []).map((entry) => entry.id).filter(Boolean));
      if (kind === "board" && state.board?.id) currentIds.add(state.board.id);
      if (kind === "boards") {
        const removedIds = [...knownBoardIds].filter((id) => !currentIds.has(id));
        const relay = relayUrl();
        for (const removedId of removedIds) {
          if (!isSharedBoard(removedId)) continue;
          if (relay) {
            try {
              fetch(`${relay}/board-delete`, {
                method: "POST",
                headers: relayHeaders(),
                body: JSON.stringify({ tab: clientId, boardId: removedId }),
                keepalive: true,
              }).catch(() => {});
            } catch {
              /* relay unreachable */
            }
          }
          removeSharedBoard(removedId);
        }
      }
      knownBoardIds = currentIds;
    }
    if (
      kind === "boards" &&
      wantedBoardId &&
      (state.boards || []).some((entry) => entry.id === wantedBoardId)
    ) {
      stopBootstrapRetry();
    }
    if (kind === "board") {
      chatSeen.clear();
      messagesEl?.replaceChildren();
      renderMembers();
    }
    if (
      (kind === "board" || kind === "geometry") &&
      pendingRemote &&
      (!state.board || pendingRemote.boardId !== state.board.id)
    ) {
      pendingRemote = null;
    }
    if (kind === "view" || kind === "board" || kind === "geometry") {
      for (const entry of remotes.values()) positionRemote(entry);
    }
    if (kind === "save") queueBoardSnapshot();
    if (
      (kind === "board" || kind === "geometry") &&
      pendingRemote &&
      !state.editing &&
      state.board &&
      pendingRemote.boardId === state.board.id
    ) {
      const pending = pendingRemote;
      pendingRemote = null;
      const stillNewer =
        !Number(pending.updatedAt) || Number(pending.updatedAt) > (Number(state.board.updatedAt) || 0);
      if (stillNewer) {
        void applyRelaySnapshot(pending.boardId).then((applied) => {
          if (!applied && state.editing && state.board?.id === pending.boardId && !pendingRemote) {
            pendingRemote = pending;
          }
        });
      }
    }
  });
  window.addEventListener("mn:settings-changed", () => {
    reconnectRelay();
    void refreshSelfAvatar().then(() => {
      announceProfile();
      renderMembers();
    });
    renderMembers();
    // Joining (saving a relay address) is the moment a waiting shared-board download can
    // finally proceed — do not depend solely on the stream-open event or the retry tick.
    bootstrapWantedBoard();
  });
  window.addEventListener("mn:relay-sync-now", () => {
    publishBoardSnapshot({ allowWhileEditing: true });
  });
  let heartbeatTicks = 0;
  window.setInterval(() => {
    heartbeatTicks += 1;
    // Re-announce profile periodically so a friend who never moves the mouse stays listed.
    if (heartbeatTicks % 6 === 0) announceProfile();
    const point = pendingPoint || lastSentPoint;
    if (!state.board || !point) return;
    pendingPoint = point;
    flushPending({ heartbeat: true });
  }, HEARTBEAT_MS);
  window.setInterval(pruneRemotes, 1000);
  // Retry a wanted board that is still missing locally (link opened before joining, host not
  // published yet, transient failures) until it appears in state.boards or the wanted id clears.
  startBootstrapRetry();

  const shareButton = document.getElementById("share-btn");
  if (shareButton) {
    shareButton.innerHTML = icon("share", 16);
    shareButton.setAttribute("aria-haspopup", "menu");
    shareButton.setAttribute("aria-expanded", "false");
    shareButton.addEventListener("click", () => toggleShareMenu(shareButton));
  }

  relayConnect();
}
