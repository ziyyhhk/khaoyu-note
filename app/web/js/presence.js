// Live presence for shared boards: remote cursors with profile name and color. Two transports:
// the web host relays cursor positions over its SSE stream (POST /api/presence), and a
// BroadcastChannel covers windows on this machine (desktop/preview). Cursor positions are world
// coordinates, throttled, and expire after a few seconds without an update.
import * as bridge from "./bridge.js";
import { authState, subscribeAuth } from "./auth.js";
import { icon } from "./icons.js";
import {
  applyRemoteBoard,
  editingCardId,
  firstOpenableBoard,
  isBoardOwned,
  isSaveInFlight,
  markBoardOwned,
  openBoard,
  refreshBoards,
  state,
  subscribe,
} from "./store.js";

const PALETTE = ["#D64545", "#E08A00", "#2F8F46", "#2B6CB0", "#7B4FB0", "#0E7C7B", "#C2497A", "#5B6BD6"];
const CURSOR_TTL_MS = 6000;
const MEMBER_TTL_MS = 120000;
const HEARTBEAT_MS = 2000;
const SEND_INTERVAL_MS = 33;
const BOARD_PUBLISH_MS = 250;
const MERGED_PUBLISH_MS = 300;
const PENDING_RETRY_MS = 500;
const CLOCK_SKEW_MS = 2000;
const REMOVED_GRACE_MS = 2500;
const REMOVED_RECHECK_MS = 2600;
const CHANNEL_NAME = "khaoyu-presence";
const SHARED_BOARDS_KEY = "ky.sharedBoards";
const BOARD_REVS_KEY = "ky.boardRevs";
const BOARD_REVS_ORIGIN_KEY = "ky.boardRevsOrigin";
const RELAY_EPOCHS_KEY = "ky.relayEpochs";
const PUBLISH_RETRY_DELAYS = [500, 1000, 2000, 5000];
const PUBLISH_RETRY_MAX_MS = 30000;
const RELAY_RETRY_MAX = 5;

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
let lastSyncedBoardId = "";
let lastChatBoardId = "";
let pendingRetryTimer = 0;
let leaveSent = false;
let viewportRectCache = null;
let viewportRectCachedAt = 0;
let lastMembersRenderAt = 0;
let cursorBoardId = "";
let pendingRemoval = null;
let pendingRemovalTimer = 0;
// Boards missing from the latest local board list, with the time they were first missed. A
// transient refresh must not make the owner delete its own relay room.
const removedPending = new Map();
let removedPendingTimer = 0;
let relayConnecting = false;
let relayRetryTimer = 0;
let relayRetryCount = 0;
let relayRetryWarned = false;
let relayRetryUrl = "";
let connectedRelayUrl = "";
let connectedRelayToken = "";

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

// Server-assigned board revisions. The relay bumps a revision on every snapshot write, which
// orders updates without trusting any device's wall clock. Comparisons use the in-memory map;
// localStorage is only a reload hint, scoped to the relay origin that wrote it so switching
// relays cannot make the new relay's lower revisions look stale.
const appliedRevs = new Map();
// Per-board apply generation: every fetch/apply chain captures the generation it started with
// and bails once a newer chain for the same board begins, so a slow response for an older
// snapshot can never land after (and overwrite) a newer one. Never reset: generations only grow.
const applyGeneration = new Map();

function beginApply(boardId) {
  if (!boardId) return 0;
  const key = String(boardId);
  const generation = (applyGeneration.get(key) || 0) + 1;
  applyGeneration.set(key, generation);
  return generation;
}

function isApplyCurrent(boardId, generation) {
  if (!boardId || !generation) return true;
  return applyGeneration.get(String(boardId)) === generation;
}

function relayOrigin() {
  try {
    const value = relayUrl();
    return value ? new URL(value).origin : "";
  } catch {
    return "";
  }
}

function storedRevOrigin() {
  try {
    return localStorage.getItem(BOARD_REVS_ORIGIN_KEY) || "";
  } catch {
    return "";
  }
}

function loadBoardRevs() {
  try {
    const parsed = JSON.parse(localStorage.getItem(BOARD_REVS_KEY) || "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return storedRevOrigin() === relayOrigin() ? parsed : {};
  } catch {
    return {};
  }
}

function boardRev(boardId) {
  if (!boardId) return 0;
  const key = `${relayOrigin()}\u0000${String(boardId)}`;
  if (!appliedRevs.has(key)) {
    const rev = Number(loadBoardRevs()[String(boardId)]);
    appliedRevs.set(key, Number.isFinite(rev) && rev > 0 ? rev : 0);
  }
  return appliedRevs.get(key) || 0;
}

function setBoardRev(boardId, rev) {
  if (!boardId) return;
  const value = Number(rev);
  if (!Number.isFinite(value) || value <= 0) return;
  // Revisions only move forward for one relay origin: a slow response must never roll back what
  // a newer snapshot already applied. A different relay origin has its own key, so switching
  // relays still starts from that relay's own numbering.
  if (value < boardRev(boardId)) return;
  const origin = relayOrigin();
  appliedRevs.set(`${origin}\u0000${String(boardId)}`, value);
  try {
    const revs = loadBoardRevs();
    revs[String(boardId)] = value;
    localStorage.setItem(BOARD_REVS_KEY, JSON.stringify(revs));
    localStorage.setItem(BOARD_REVS_ORIGIN_KEY, origin);
  } catch {
    /* storage unavailable */
  }
}

// Opening a board reloads it from the local database, which may be older than what this session
// already applied from the relay. Forget the revision hint and the sync bookkeeping for it so
// syncOpenedBoard decides from a fresh relay snapshot instead of ignoring events as already
// seen. The entry is deleted (never lowered), so the monotonic guard for normal applies stays.
function forgetBoardRev(boardId) {
  if (!boardId) return;
  resetBoardRev(boardId);
  lastPublishedContent.delete(boardId);
  lastSyncedBoards.delete(boardId);
  pendingBoardPublish.delete(boardId);
  pendingBoardBaseRev.delete(boardId);
  cancelPublishRetry(boardId);
}

// A deleted relay room restarts its revision numbering at 1, so the monotonic guard must be
// reset for that board only when the relay confirms the removal. Normal applies never do this.
function resetBoardRev(boardId) {
  if (!boardId) return;
  const origin = relayOrigin();
  appliedRevs.delete(`${origin}\u0000${String(boardId)}`);
  try {
    const revs = loadBoardRevs();
    if (!Object.prototype.hasOwnProperty.call(revs, String(boardId))) return;
    delete revs[String(boardId)];
    localStorage.setItem(BOARD_REVS_KEY, JSON.stringify(revs));
    localStorage.setItem(BOARD_REVS_ORIGIN_KEY, origin);
  } catch {
    /* storage unavailable */
  }
}

function loadRelayEpochs() {
  try {
    const parsed = JSON.parse(localStorage.getItem(RELAY_EPOCHS_KEY) || "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed;
  } catch {
    return {};
  }
}

function relayEpoch(origin) {
  const key = String(origin || relayOrigin() || "");
  if (!key) return "";
  const value = loadRelayEpochs()[key];
  return value == null ? "" : String(value);
}

// The relay reports an epoch that changes when its data file is recreated. A changed epoch means
// revision numbering restarted, so any revision or merge base remembered from the old incarnation
// of the same origin would wrongly reject (or merge against) the new relay's snapshots.
function noteRelayEpoch(origin, epoch) {
  if (epoch == null) return;
  const key = String(origin || relayOrigin() || "");
  const value = String(epoch);
  if (!key || !value) return;
  const previous = relayEpoch(key);
  if (previous === value) return;
  if (previous) {
    const prefix = `${key}\u0000`;
    for (const appliedKey of [...appliedRevs.keys()]) {
      if (appliedKey.startsWith(prefix)) appliedRevs.delete(appliedKey);
    }
    try {
      if (storedRevOrigin() === key) {
        localStorage.removeItem(BOARD_REVS_KEY);
        localStorage.removeItem(BOARD_REVS_ORIGIN_KEY);
      }
    } catch {
      /* storage unavailable */
    }
    lastSyncedBoards.clear();
    lastPublishedContent.clear();
  }
  try {
    const epochs = loadRelayEpochs();
    epochs[key] = value;
    localStorage.setItem(RELAY_EPOCHS_KEY, JSON.stringify(epochs));
  } catch {
    /* storage unavailable */
  }
}

function isEditing() {
  try {
    return Boolean(editingCardId());
  } catch {
    return Boolean(state.editing);
  }
}

function dispatchPresenceStatus(detail) {
  try {
    window.dispatchEvent(new CustomEvent("mn:presence-status", { detail }));
  } catch {
    /* status listeners are optional */
  }
}

function dispatchRelayStatus(connected) {
  try {
    window.dispatchEvent(
      new CustomEvent("mn:relay-status", { detail: { connected: Boolean(connected) } })
    );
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
  // Keep the last good avatar while the new one loads (and if it fails): clearing it up front
  // would flicker the member row back to initials on every settings change.
  const previous = selfAvatarData;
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
    selfAvatarData = previous;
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
  const now = Date.now();
  if (viewportRectCache && now - viewportRectCachedAt < 1000) return viewportRectCache;
  viewportRectCache = document.getElementById("viewport")?.getBoundingClientRect() || null;
  viewportRectCachedAt = now;
  return viewportRectCache;
}

function invalidateViewportRect() {
  viewportRectCache = null;
  viewportRectCachedAt = 0;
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
  const transform = `translate(${state.view.x + entry.x * zoom}px, ${state.view.y + entry.y * zoom}px)`;
  if (entry.transform === transform) return;
  entry.transform = transform;
  el.style.transform = transform;
}

function removeRemote(id) {
  const entry = remotes.get(id);
  if (!entry) return;
  entry.el.remove();
  remotes.delete(id);
  renderMembers();
}

function clearRemoteMembers() {
  for (const entry of remotes.values()) entry.el?.remove();
  remotes.clear();
  membersSignature = "";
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
  // Profile-only/cursorless payloads may carry x/y only so older relays accept them: never
  // treat those coordinates as cursor movement. They still create/update the member entry
  // below (updatedAt, boardId, name, color, avatar) without touching x/y/cursorAt. Keep the
  // entry even when the remote is on another board: the member list shows everyone, while
  // positionRemote hides their cursor until both sides view the same board.
  const noCursor = Boolean(data.profileOnly || data.cursorless);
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
      transform: "",
    };
    remotes.set(id, entry);
  }
  // A profile-only payload carries boardId:"" when the sender has no board open: it must not
  // erase the board this member was last seen on. Only a non-empty boardId, or a cursor-bearing
  // payload's boardId, may replace entry.boardId.
  const payloadBoardId = String(data.boardId || "");
  if (payloadBoardId || (hasCoords && !noCursor)) entry.boardId = payloadBoardId;
  if (hasCoords && !data.heartbeat && !noCursor) {
    entry.x = x;
    entry.y = y;
    entry.cursorAt = Date.now();
  }
  entry.updatedAt = Date.now();
  if ("avatar" in data || data.profileOnly) {
    // A profile-only announce without an avatar must not erase the last one we saw.
    const avatar = validAvatarData(data.avatar);
    if (avatar) entry.avatar = avatar;
  }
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
  renderMembersThrottled();
}

function renderMembersThrottled() {
  const now = Date.now();
  if (now - lastMembersRenderAt < 500) return;
  lastMembersRenderAt = now;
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
  const point = lastSentPoint ?? pendingPoint ?? { x: 0, y: 0 };
  transportSendProfile({
    tab: clientId,
    boardId: state.board?.id || "",
    name,
    color,
    avatar: selfAvatarData || undefined,
    x: point.x,
    y: point.y,
    profileOnly: true,
  });
}

function transportSend(data) {
  try {
    channel?.postMessage(data);
  } catch {
    /* channel closed */
  }
  // Cursor coordinates are disposable: a dropped frame is replaced 33ms later. Only the leave
  // message has to survive the page going away, so keepalive is reserved for it.
  const keepalive = data?.left ? { keepalive: true } : {};
  const relay = relayUrl();
  if (relay) {
    if (relayAuthMode === "required" && !relayToken()) return;
    fetch(`${relay}/presence`, {
      method: "POST",
      headers: relayHeaders(),
      body: JSON.stringify(data),
      ...keepalive,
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
      ...keepalive,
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
  if (leaveSent || !state.board) return;
  leaveSent = true;
  transportSend({ tab: clientId, boardId: state.board.id, left: true });
}

// Board snapshots ride the relay too: writes are throttled (250ms trailing), carry the last
// server revision as baseRev, and reconcile on revision conflicts so a slow or skewed clock can
// never silently drop an update. Snapshots publish while a card editor is open as well.
function localBoardUpdatedAt() {
  return Number(state.board?.updatedAt) || 0;
}

async function fetchBoardSnapshot(boardId) {
  const relay = relayUrl();
  if (!relay || !boardId) return null;
  try {
    const response = await fetch(`${relay}/board/${encodeURIComponent(boardId)}`, {
      headers: relayHeaders(),
    });
    if (response.status === 404) return { data: null, rev: 0, updatedAt: 0, missing: true };
    if (!response.ok) return null;
    const snapshot = await response.json();
    noteRelayEpoch(relayOrigin(), snapshot?.epoch);
    return {
      data: snapshot?.data || null,
      rev: Number(snapshot?.rev) || 0,
      updatedAt: Number(snapshot?.updatedAt) || 0,
      epoch: String(snapshot?.epoch || ""),
      missing: false,
    };
  } catch {
    return null;
  }
}

const lastPublishedContent = new Map();
// The board document last known to be on the relay, per board id: the base for the three-way
// merge used when a local edit was made while the relay was unreachable. In memory only, so a
// reload never trusts a base the relay may have moved past.
const lastSyncedBoards = new Map();
// baseRev for the next queued publish when a merge must republish on top of the remote revision.
const pendingBoardBaseRev = new Map();
let publishRetry = null;

function cloneBoardValue(value) {
  try {
    return value == null ? value : JSON.parse(JSON.stringify(value));
  } catch {
    return null;
  }
}

function rememberSyncedBoard(boardId, board) {
  if (!boardId || !board || typeof board !== "object") return;
  const copy = cloneBoardValue(board);
  if (copy && typeof copy === "object") lastSyncedBoards.set(String(boardId), copy);
}

// Publish one board document, which is not necessarily the board that is open now: the save
// queue captures the board object, so switching boards inside the throttle window still
// publishes the board that was edited.
function publishBoardData(board, options = {}) {
  const relay = relayUrl();
  if (!board || !board.id || !relay) return Promise.resolve(false);
  if (relayAuthMode === "required" && !relayToken()) {
    schedulePublishRetry(board);
    return Promise.resolve(false);
  }
  const boardId = board.id;
  const origin = relayOrigin();
  const baseRev = options.baseRev != null ? Number(options.baseRev) || 0 : boardRev(boardId);
  const content = boardContentKey(board);
  // Snapshot what is actually sent: the open board keeps changing while the request is in flight.
  const published = cloneBoardValue(board);
  if (!options.force && content && lastPublishedContent.get(boardId) === content) {
    return Promise.resolve(false);
  }
  addSharedBoard(boardId);
  // No keepalive on this fetch: Chromium/WebView2 reject keepalive bodies over ~64KB, which
  // would silently drop every publish of an image-heavy board.
  return fetch(`${relay}/board`, {
    method: "POST",
    headers: relayHeaders(),
    body: JSON.stringify({
      tab: clientId,
      boardId,
      updatedAt: Number(board.updatedAt) || Date.now(),
      baseRev,
      data: board,
    }),
  })
    .then(async (response) => {
      if (response.status === 409) {
        cancelPublishRetry(boardId);
        // The relay holds someone else's content now: whatever we republish after reconciling
        // must not be skipped as "already published".
        lastPublishedContent.delete(boardId);
        let conflict = null;
        try {
          conflict = await response.json();
        } catch {
          /* conflict body is optional */
        }
        await handleBoardConflict(boardId, conflict);
        return false;
      }
      if (!response.ok) {
        schedulePublishRetry(board);
        return false;
      }
      let result = null;
      try {
        result = await response.json();
      } catch {
        /* the relay may answer without a body */
      }
      // The relay may have changed while this write was in flight: its rev belongs to the
      // endpoint we sent it to, not to whatever relay is configured now.
      if (relayOrigin() === origin) {
        const rev = Number(result?.rev) || 0;
        if (rev) setBoardRev(boardId, rev);
        if (content) lastPublishedContent.set(boardId, content);
        rememberSyncedBoard(boardId, published);
      }
      cancelPublishRetry(boardId);
      try {
        window.dispatchEvent(new CustomEvent("mn:presence-synced", { detail: { boardId } }));
      } catch {
        /* sync listeners are optional */
      }
      return true;
    })
    .catch(() => {
      schedulePublishRetry(board);
      return false;
    });
}

function boardContentKey(board) {
  try {
    // updatedAt changes on every markDirty; it is not content and must not defeat the skip.
    return JSON.stringify(board, (key, value) => (key === "updatedAt" ? undefined : value));
  } catch {
    return "";
  }
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") {
    const sorted = {};
    for (const key of Object.keys(value).sort()) sorted[key] = stableValue(value[key]);
    return sorted;
  }
  return value;
}

// Key-order-independent content key. Timestamps are not content: two documents that differ
// only by updatedAt count as equal.
function valueKey(value) {
  try {
    const text = JSON.stringify(stableValue(value), (key, item) =>
      key === "updatedAt" ? undefined : item
    );
    return typeof text === "string" ? text : "";
  } catch {
    return "";
  }
}

function sameValue(a, b) {
  return valueKey(a) === valueKey(b);
}

function indexById(items) {
  const indexed = new Map();
  if (!Array.isArray(items)) return indexed;
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const id = String(item.id || "");
    if (!id || indexed.has(id)) continue;
    indexed.set(id, item);
  }
  return indexed;
}

// Id-less entries are identified by their endpoints when they look like connections, so the
// local copy of the same edge wins instead of both copies piling up. Everything else falls back
// to its content.
function unkeyedKey(item) {
  if (item && typeof item === "object" && item.from != null && item.to != null) {
    return `edge:${String(item.from)}\u0000${String(item.to)}`;
  }
  return valueKey(item);
}

function appendUnkeyed(target, items, seen) {
  if (!Array.isArray(items)) return;
  for (const item of items) {
    if (!item || typeof item !== "object" || String(item.id || "")) continue;
    const key = unkeyedKey(item);
    if (seen.has(key)) continue;
    seen.add(key);
    target.push(cloneBoardValue(item));
  }
}

// Id-based three-way merge for cards and connections. Items without an id cannot be keyed, so
// they fall back to a union where local entries win duplicates.
function mergeKeyedItems(baseItems, localItems, remoteItems) {
  const base = indexById(baseItems);
  const local = indexById(localItems);
  const remote = indexById(remoteItems);
  const order = [];
  const seen = new Set();
  for (const items of [localItems, remoteItems, baseItems]) {
    if (!Array.isArray(items)) continue;
    for (const item of items) {
      const id = String(item?.id || "");
      if (!id || seen.has(id)) continue;
      seen.add(id);
      order.push(id);
    }
  }
  const merged = [];
  for (const id of order) {
    const inBase = base.has(id);
    const inLocal = local.has(id);
    const inRemote = remote.has(id);
    const baseItem = base.get(id);
    const localItem = local.get(id);
    const remoteItem = remote.get(id);
    if (inBase && !inLocal) continue; // deleted locally
    if (inBase && !inRemote) {
      // Deleted remotely: local edits made after the base keep the item alive.
      if (inLocal && !sameValue(localItem, baseItem)) merged.push(cloneBoardValue(localItem));
      continue;
    }
    if (!inLocal) {
      if (inRemote) merged.push(cloneBoardValue(remoteItem));
      continue;
    }
    if (!inRemote) {
      merged.push(cloneBoardValue(localItem));
      continue;
    }
    if (!inBase) {
      // Created on both sides with the same id: keep both sides' fields, local wins.
      merged.push({ ...cloneBoardValue(remoteItem), ...cloneBoardValue(localItem) });
      continue;
    }
    const localChanged = !sameValue(localItem, baseItem);
    const remoteChanged = !sameValue(remoteItem, baseItem);
    if (!localChanged) merged.push(cloneBoardValue(remoteItem));
    else if (!remoteChanged) merged.push(cloneBoardValue(localItem));
    else merged.push({ ...cloneBoardValue(remoteItem), ...cloneBoardValue(localItem) });
  }
  const unkeyed = new Set();
  appendUnkeyed(merged, localItems, unkeyed);
  appendUnkeyed(merged, remoteItems, unkeyed);
  return merged;
}

// Board fields take the local value when local changed it since the base, otherwise the remote
// one. Cards and connections merge per id; board.id stays and updatedAt is never bumped here.
function mergeBoardDocuments(base, local, remote) {
  const merged = {};
  const keys = new Set([
    ...Object.keys(base || {}),
    ...Object.keys(local || {}),
    ...Object.keys(remote || {}),
  ]);
  for (const key of keys) {
    if (key === "cards" || key === "connections") continue;
    const baseValue = base ? base[key] : undefined;
    const localValue = local ? local[key] : undefined;
    const remoteValue = remote ? remote[key] : undefined;
    let value;
    if (key === "id") {
      value = localValue ?? remoteValue ?? baseValue;
    } else if (key === "updatedAt") {
      // sameValue ignores timestamps, so compare this field directly and never bump it.
      value = localValue !== baseValue ? localValue : remoteValue;
    } else {
      value = !sameValue(localValue, baseValue) ? localValue : remoteValue;
    }
    if (value === undefined) delete merged[key];
    else merged[key] = cloneBoardValue(value);
  }
  merged.cards = mergeKeyedItems(base?.cards, local?.cards, remote?.cards);
  merged.connections = mergeKeyedItems(base?.connections, local?.connections, remote?.connections);
  if (!merged.id) merged.id = local?.id || remote?.id || base?.id;
  return merged;
}

function publishBoardSnapshot(options = {}) {
  if (!state.board) return Promise.resolve(false);
  return publishBoardData(state.board, options);
}

function notifyPresenceSyncError(message) {
  try {
    window.dispatchEvent(new CustomEvent("mn:presence-sync-error", { detail: { message } }));
  } catch {
    /* status listeners are optional */
  }
}

// One retry slot: the captured board is retried even if the user switches boards meanwhile.
// Cancellation happens on success, conflict, or deletion in the publish paths -- a board switch
// alone no longer cancels it.
function cancelPublishRetry(boardId = "") {
  if (!publishRetry) return;
  if (boardId && publishRetry.boardId !== boardId) return;
  if (publishRetry.timer) window.clearTimeout(publishRetry.timer);
  publishRetry = null;
}

function schedulePublishRetry(board) {
  const boardId = board?.id;
  if (!boardId || !relayUrl()) return;
  if (publishRetry && publishRetry.boardId !== boardId) cancelPublishRetry();
  if (!publishRetry) {
    publishRetry = { boardId, board, attempt: 0, startedAt: Date.now(), timer: 0 };
    notifyPresenceSyncError("Live sync could not publish this board. Retrying…");
  }
  const retry = publishRetry;
  retry.board = board;
  if (retry.timer) return;
  if (Date.now() - retry.startedAt > PUBLISH_RETRY_MAX_MS) {
    cancelPublishRetry();
    notifyPresenceSyncError(
      "Live sync gave up publishing this board. Check the relay address in Settings."
    );
    return;
  }
  const delay = PUBLISH_RETRY_DELAYS[Math.min(retry.attempt, PUBLISH_RETRY_DELAYS.length - 1)];
  retry.attempt += 1;
  retry.timer = window.setTimeout(() => {
    retry.timer = 0;
    if (publishRetry !== retry) return;
    const retryBoard = retry.board || board;
    void publishBoardData(retryBoard).then((ok) => {
      // A skipped publish (identical content) schedules nothing: drop the stale retry so it
      // cannot block or prematurely expire the next one.
      if (!ok && publishRetry === retry && !retry.timer) cancelPublishRetry();
    });
  }, delay);
}

const pendingBoardPublish = new Map();

function flushQueuedBoardPublishes() {
  boardTimer = 0;
  const queued = [...pendingBoardPublish.entries()];
  pendingBoardPublish.clear();
  for (const [boardId, board] of queued) {
    const baseRev = pendingBoardBaseRev.get(boardId);
    pendingBoardBaseRev.delete(boardId);
    void publishBoardData(board, baseRev != null ? { baseRev } : {});
  }
}

function queueBoardSnapshot() {
  if (!relayUrl() || !state.board) return;
  // A normal save publishes on top of whatever revision was applied last.
  pendingBoardBaseRev.delete(state.board.id);
  pendingBoardPublish.set(state.board.id, state.board);
  if (boardTimer) return;
  boardTimer = window.setTimeout(flushQueuedBoardPublishes, BOARD_PUBLISH_MS);
}

function scheduleMergedPublish(baseRev) {
  if (!state.board) return;
  const boardId = state.board.id;
  if (baseRev != null) pendingBoardBaseRev.set(boardId, Number(baseRev) || 0);
  else pendingBoardBaseRev.delete(boardId);
  pendingBoardPublish.set(boardId, state.board);
  if (boardTimer) return;
  boardTimer = window.setTimeout(flushQueuedBoardPublishes, MERGED_PUBLISH_MS);
}

async function applyRemoteSnapshot(boardId, remote, generation = 0) {
  if (!remote?.data || !state.board || state.board.id !== boardId) return false;
  const gen = generation || beginApply(boardId);
  if (!isApplyCurrent(boardId, gen)) return false;
  const remoteRev = Number(remote.rev) || 0;
  // Re-check after the fetch: a newer snapshot may have been applied while this one was in flight.
  if (remoteRev && remoteRev < boardRev(boardId)) return false;
  // Remember what the relay holds before applyRemoteBoard may preserve editor text into it.
  const remoteBoard = remote.data.id === boardId ? cloneBoardValue(remote.data) : null;
  const applied = await applyRemoteBoard(remote.data);
  if (!isApplyCurrent(boardId, gen)) return false;
  if (remoteBoard) rememberSyncedBoard(boardId, remoteBoard);
  if (applied) setBoardRev(boardId, remote.rev);
  // Only a real merge (preserved editor text or local edits) needs to be pushed back; an
  // identical board would just bounce the same content around the relay.
  if (applied && state.dirty && state.board?.id === boardId) scheduleMergedPublish();
  return applied;
}

// Three-way merge for the reconnect case: base is the last board known to be on the relay, local
// is the open board and remote is what the relay has now. Both sides keep their changes instead
// of one whole document replacing the other.
async function mergeRemoteBoard(boardId, remote, generation = 0) {
  if (!remote?.data || !state.board || state.board.id !== boardId) return false;
  const gen = generation || beginApply(boardId);
  if (!isApplyCurrent(boardId, gen)) return false;
  const base = lastSyncedBoards.get(String(boardId));
  if (!base) return applyRemoteSnapshot(boardId, remote, gen);
  const remoteRev = Number(remote.rev) || 0;
  // Re-check after the fetch: never merge an older snapshot over a newer applied revision.
  if (remoteRev && remoteRev < boardRev(boardId)) return false;
  if (boardContentKey(state.board) === boardContentKey(base)) {
    return applyRemoteSnapshot(boardId, remote, gen);
  }
  if (isSaveInFlight()) {
    deferRemote(boardId, remoteRev);
    return false;
  }
  const merged = mergeBoardDocuments(base, state.board, remote.data);
  merged.id = state.board.id || merged.id || boardId;
  if (!isApplyCurrent(boardId, gen)) return false;
  const applied = await applyRemoteBoard(merged);
  // A newer chain may have started while this merge was applying: only the newest generation
  // may record the revision/base or republish its result.
  if (!isApplyCurrent(boardId, gen)) return false;
  if (!applied) return false;
  setBoardRev(boardId, remoteRev);
  rememberSyncedBoard(boardId, remote.data);
  // Republish the combined result once, on top of the remote revision, so the friend gets this
  // side's edits too. An identical result needs no publish.
  if (boardContentKey(state.board) !== boardContentKey(remote.data)) {
    // Rev-less relays fall back to the last applied revision at flush time.
    scheduleMergedPublish(remoteRev || undefined);
  }
  return true;
}

function deferRemote(boardId, rev) {
  const value = Number(rev) || 0;
  if (
    !pendingRemote ||
    pendingRemote.boardId !== boardId ||
    value >= (Number(pendingRemote.rev) || 0)
  ) {
    pendingRemote = { boardId, rev: value };
    schedulePendingRetry();
  }
}

// Shared newer-wins rule: the relay revision orders snapshots. For rev-less relays the fetched
// snapshot's content decides instead of a skewed wall clock, so a friend's newer edit is never
// discarded by clock comparison. When both sides changed since the last synced base, a
// three-way merge replaces newer-wins.
async function reconcileRemote(boardId, remote, generation = 0) {
  // A new relay epoch resets revision state first, so a snapshot whose rev is lower than the old
  // incarnation's stored rev is not mistaken for already-seen content.
  noteRelayEpoch(relayOrigin(), remote?.epoch);
  if (!state.board || state.board.id !== boardId) return false;
  const gen = generation || beginApply(boardId);
  if (!isApplyCurrent(boardId, gen)) return false;
  const remoteRev = Number(remote?.rev) || 0;
  const base = lastSyncedBoards.get(String(boardId));
  const localChanged = Boolean(base) && boardContentKey(state.board) !== boardContentKey(base);
  if (localChanged) {
    // The merge waits for an open card editor (the caret must not move under it) and for an
    // in-flight save (an older snapshot is being written and must finish first).
    if (isEditing()) {
      deferRemote(boardId, remoteRev);
      return false;
    }
    return mergeRemoteBoard(boardId, remote, gen);
  }
  if (isEditing() || state.dirty) {
    deferRemote(boardId, remoteRev);
    return false;
  }
  if (remoteRev > 0) {
    if (remoteRev <= boardRev(boardId)) return false;
    return applyRemoteSnapshot(boardId, remote, gen);
  }
  // Rev-less relay: a skewed wall clock must not reject the fetched snapshot. The editing/dirty
  // and merge cases are handled above, so differing content applies the remote here instead of
  // publishing the local copy back over it on a clock comparison.
  if (boardContentKey(state.board) !== boardContentKey(remote?.data)) {
    return applyRemoteSnapshot(boardId, remote, gen);
  }
  if (remote.data?.id === boardId) rememberSyncedBoard(boardId, remote.data);
  return false;
}

async function handleBoardConflict(boardId, conflict) {
  if (!state.board || state.board.id !== boardId) return;
  const conflictRev = Number(conflict?.rev) || 0;
  const generation = beginApply(boardId);
  const base = lastSyncedBoards.get(String(boardId));
  if (!base) {
    // No merge base: keep the old rule, where unsaved local edits win over the conflict.
    if (state.dirty) {
      publishBoardSnapshot({ baseRev: conflictRev });
      return;
    }
    const remote = await fetchBoardSnapshot(boardId);
    if (!isApplyCurrent(boardId, generation)) return;
    if (!remote || !remote.data) return;
    await reconcileRemote(boardId, remote, generation);
    return;
  }
  const remote = await fetchBoardSnapshot(boardId);
  if (!isApplyCurrent(boardId, generation)) return;
  if (!remote || !remote.data) {
    if (state.dirty) publishBoardSnapshot({ baseRev: conflictRev });
    return;
  }
  if (isEditing() || isSaveInFlight()) {
    deferRemote(boardId, Number(remote.rev) || conflictRev);
    return;
  }
  await mergeRemoteBoard(boardId, remote, generation);
}

// Board switch/creation: make the board visible to friends even before its first edit, and pull
// a newer remote copy when the local one is behind. The relay revision decides when one is sent;
// the wall clock only decides at open for rev-less relays, where offline edits (local updatedAt
// clearly newer, beyond the skew tolerance) must win over the remote copy.
async function syncOpenedBoard(boardId) {
  if (!boardId || !relayUrl()) return;
  if (!state.board || state.board.id !== boardId) return;
  const generation = beginApply(boardId);
  const remote = await fetchBoardSnapshot(boardId);
  if (!isApplyCurrent(boardId, generation)) return;
  if (!remote) {
    if (state.board?.id === boardId) {
      deferRemote(boardId, 0);
      schedulePendingRetry();
    }
    return;
  }
  if (!state.board || state.board.id !== boardId) return;
  const remoteRev = Number(remote.rev) || 0;
  const remoteAt = Number(remote.updatedAt) || 0;
  if (remote.missing || !remote.data) {
    publishBoardSnapshot({ baseRev: 0 });
    return;
  }
  if (remoteRev > 0) {
    if (remoteRev > boardRev(boardId)) {
      await reconcileRemote(boardId, remote, generation);
    } else if (boardContentKey(state.board) !== boardContentKey(remote.data)) {
      // Same revision, different content: edits saved locally never reached the relay, so push
      // them on top of the remote revision instead of dropping them on a clock comparison.
      publishBoardSnapshot({ baseRev: remoteRev });
    }
    return;
  }
  // Rev-less relay only: treat the remote as newer unless the local copy is clearly newer
  // beyond the skew tolerance; reconcileRemote then applies differing content or defers.
  if (remoteAt > localBoardUpdatedAt() - CLOCK_SKEW_MS) {
    await reconcileRemote(boardId, remote, generation);
    return;
  }
  publishBoardSnapshot({ baseRev: 0 });
}

function schedulePendingRetry() {
  if (pendingRetryTimer || !pendingRemote) return;
  pendingRetryTimer = window.setTimeout(() => {
    pendingRetryTimer = 0;
    void processPendingRemote();
  }, PENDING_RETRY_MS);
}

async function processPendingRemote() {
  const pending = pendingRemote;
  if (!pending) return;
  if (!state.board || pending.boardId !== state.board.id) {
    pendingRemote = null;
    return;
  }
  if (isEditing() || state.dirty) {
    schedulePendingRetry();
    return;
  }
  const generation = beginApply(pending.boardId);
  const remote = await fetchBoardSnapshot(pending.boardId);
  if (!isApplyCurrent(pending.boardId, generation)) {
    // A newer chain took over; keep the deferred work alive for it instead of dropping it.
    if (pendingRemote) schedulePendingRetry();
    return;
  }
  if (!remote || !remote.data) {
    schedulePendingRetry();
    return;
  }
  const remoteRev = Number(remote.rev) || 0;
  const latestRev = Number(pendingRemote?.rev) || 0;
  if (remoteRev && latestRev && remoteRev < latestRev) {
    schedulePendingRetry();
    return;
  }
  pendingRemote = null;
  const applied = await reconcileRemote(pending.boardId, remote, generation);
  // A failed apply must not drop the pending work; a definitive "nothing to do" (the remote is
  // not newer than what we already applied) must not keep retrying forever.
  if (
    !applied &&
    !pendingRemote &&
    remote.data &&
    remote.data.id === pending.boardId &&
    remoteRev > boardRev(pending.boardId)
  ) {
    pendingRemote = pending;
    schedulePendingRetry();
  }
}

// A board delete that arrives while this board is being edited or saved must wait: deleting the
// board underneath an in-flight save would lose the edit or resurrect the board.
function removalBlocked(boardId) {
  if (!state.board || state.board.id !== boardId) return false;
  return Boolean(state.editing) || Boolean(state.dirty) || isSaveInFlight();
}

function schedulePendingRemoval() {
  if (pendingRemovalTimer || !pendingRemoval) return;
  pendingRemovalTimer = window.setTimeout(() => {
    pendingRemovalTimer = 0;
    void processPendingRemoval();
  }, 1000);
}

async function processPendingRemoval() {
  const pending = pendingRemoval;
  if (!pending) return;
  if (pendingRemovalTimer) {
    window.clearTimeout(pendingRemovalTimer);
    pendingRemovalTimer = 0;
  }
  if (removalBlocked(pending.boardId)) {
    schedulePendingRemoval();
    return;
  }
  pendingRemoval = null;
  await applyBoardRemoval(pending.boardId);
}

async function applyBoardRemoval(boardId) {
  const wasCurrent = state.board?.id === boardId;
  const existsLocally = wasCurrent || (state.boards || []).some((entry) => entry.id === boardId);
  if (!existsLocally) return;
  // A save that just finished may have queued a publish for this board: drop it so the relay
  // copy is not recreated right after the removal.
  pendingBoardPublish.delete(boardId);
  pendingBoardBaseRev.delete(boardId);
  lastPublishedContent.delete(boardId);
  lastSyncedBoards.delete(boardId);
  cancelPublishRetry(boardId);
  try {
    await bridge.deleteBoard(boardId);
    await refreshBoards();
    if (wasCurrent) {
      const next = firstOpenableBoard();
      if (next) {
        await openBoard(next.id, { flush: false });
        return;
      }
    }
    window.dispatchEvent(
      new CustomEvent("mn:toast", { detail: { message: "A shared board was deleted by its host" } })
    );
  } catch {
    /* deleting a removed shared board is best-effort */
  }
}

// The open board is always part of the local set: a board list refresh that transiently omits
// it must never look like the user deleted it.
function currentBoardIds() {
  const ids = new Set((state.boards || []).map((entry) => entry.id).filter(Boolean));
  if (state.board?.id) ids.add(state.board.id);
  return ids;
}

function scheduleRemovedCheck() {
  if (removedPendingTimer) window.clearTimeout(removedPendingTimer);
  removedPendingTimer = 0;
  if (!removedPending.size) return;
  removedPendingTimer = window.setTimeout(() => {
    removedPendingTimer = 0;
    propagateRemovedBoards();
  }, REMOVED_RECHECK_MS);
}

// Start the clock for newly missing boards and forget the ones that reappeared.
function noteBoardList(currentIds) {
  const now = Date.now();
  for (const boardId of knownBoardIds) {
    if (!currentIds.has(boardId) && !removedPending.has(boardId)) {
      removedPending.set(boardId, now);
    }
  }
  for (const boardId of [...removedPending.keys()]) {
    if (currentIds.has(boardId)) removedPending.delete(boardId);
  }
  scheduleRemovedCheck();
  propagateRemovedBoards();
}

// Only after a board has been continuously missing for the grace window do we tell the relay
// (owner only) and drop the local sync bookkeeping. Saves and open editors postpone it.
function propagateRemovedBoards() {
  if (!removedPending.size) return;
  if (isSaveInFlight() || state.editing) {
    scheduleRemovedCheck();
    return;
  }
  const currentIds = currentBoardIds();
  const now = Date.now();
  for (const [boardId, missingSince] of [...removedPending]) {
    if (currentIds.has(boardId) || boardId === state.board?.id) {
      removedPending.delete(boardId);
      continue;
    }
    if (now - missingSince < REMOVED_GRACE_MS) continue;
    removedPending.delete(boardId);
    if (!isSharedBoard(boardId)) continue;
    const relay = relayUrl();
    // Only the owner tells the relay to delete the board: a friend who merely opened or
    // downloaded it must not delete the host's copy.
    if (relay && isBoardOwned(boardId)) {
      try {
        fetch(`${relay}/board-delete`, {
          method: "POST",
          headers: relayHeaders(),
          body: JSON.stringify({ tab: clientId, boardId }),
          keepalive: true,
        }).catch(() => {});
      } catch {
        /* relay unreachable */
      }
    }
    lastPublishedContent.delete(boardId);
    lastSyncedBoards.delete(boardId);
    pendingBoardPublish.delete(boardId);
    pendingBoardBaseRev.delete(boardId);
    cancelPublishRetry(boardId);
    removeSharedBoard(boardId);
  }
}

async function onRelayBoard(event) {
  try {
    const data = JSON.parse(event.data);
    const relay = relayUrl();
    if (!relay || !data.boardId) return;
    noteRelayEpoch(relayOrigin(), data.epoch);
    if (data.removed) {
      const boardId = String(data.boardId);
      // The room is gone: a later recreation starts at rev 1, so the monotonic guard must not
      // reject it. This is the only place a board revision is allowed to go backwards.
      resetBoardRev(boardId);
      removedPending.delete(boardId);
      if (!isSharedBoard(boardId)) return;
      removeSharedBoard(boardId);
      lastPublishedContent.delete(boardId);
      lastSyncedBoards.delete(boardId);
      pendingBoardPublish.delete(boardId);
      pendingBoardBaseRev.delete(boardId);
      cancelPublishRetry(boardId);
      const existsLocally =
        state.board?.id === boardId || (state.boards || []).some((entry) => entry.id === boardId);
      if (!existsLocally) return;
      if (removalBlocked(boardId)) {
        pendingRemoval = { boardId };
        schedulePendingRemoval();
        return;
      }
      await applyBoardRemoval(boardId);
      return;
    }
    if (!state.board || data.boardId !== state.board.id) {
      // A board this device does not have yet (or is not viewing): download it from the relay so
      // a shared link works for friends on their own machines, then open it if it was wanted.
      void bootstrapBoard(data.boardId);
      return;
    }
    const rev = Number(data.rev) || 0;
    if (rev) {
      if (rev <= boardRev(data.boardId)) return;
    }
    // Rev-less event: the payload carries no content to compare, so fetch below and let
    // reconcileRemote decide (apply differing content, or defer while editing/dirty) instead
    // of rejecting the snapshot on a skewed wall-clock comparison here.
    const base = lastSyncedBoards.get(String(data.boardId));
    const localChanged =
      Boolean(base) && boardContentKey(state.board) !== boardContentKey(base);
    if (!localChanged) {
      if (isEditing() || state.dirty) {
        deferRemote(data.boardId, rev);
        return;
      }
    } else if (isEditing()) {
      // A merge would move the document under the open editor: keep it pending instead.
      deferRemote(data.boardId, rev);
      return;
    }
    const generation = beginApply(data.boardId);
    const remote = await fetchBoardSnapshot(data.boardId);
    // A newer event/fetch for this board may have resolved while this one was waiting.
    if (!isApplyCurrent(data.boardId, generation)) return;
    if (!remote || !remote.data) {
      deferRemote(data.boardId, rev);
      schedulePendingRetry();
      return;
    }
    await reconcileRemote(data.boardId, remote, generation);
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
      noteRelayEpoch(relayOrigin(), snapshot.epoch);
      try {
        await bridge.saveBoard(snapshot.data.id, JSON.stringify(snapshot.data), null);
        addSharedBoard(boardId);
        setBoardRev(boardId, snapshot.rev);
        rememberSyncedBoard(boardId, snapshot.data);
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
      // One-shot: the wanted board is open (or opening) now, so nothing should keep chasing it
      // and re-opening it from the local database on later relay events.
      wantedBoardId = "";
      stopBootstrapRetry();
      window.dispatchEvent(new CustomEvent("mn:deep-link", { detail: { boardId } }));
    }
  } catch {
    bootstrapAttempted.delete(boardId);
    if (boardId === wantedBoardId) startBootstrapRetry();
  }
}

async function relayConnect() {
  const relay = relayUrl();
  if (relayEvents || relayConnecting || !relay) return;
  relayConnecting = true;
  try {
    try {
      const config = await (await fetch(`${relay}/config`)).json();
      relayAuthMode = config.auth === "open" ? "open" : "required";
      noteRelayEpoch(relayOrigin(), config?.epoch);
    } catch {
      relayAuthMode = "open";
    }
    if (relayAuthMode === "required" && !relayToken()) {
      dispatchRelayStatus(false);
      scheduleRelayReconnect();
      return;
    }
    if (relayEvents || relayUrl() !== relay) return;
    const token = relayToken();
    const url = `${relay}/events?tab=${encodeURIComponent(clientId)}${token ? `&token=${encodeURIComponent(token)}` : ""}`;
    const source = new EventSource(url);
    relayEvents = source;
    connectedRelayUrl = relay;
    connectedRelayToken = token;
    source.addEventListener("open", () => {
      if (relayEvents !== source) return;
      relayRetryCount = 0;
      relayRetryWarned = false;
      dispatchPresenceStatus({ mode: "relay", connected: true });
      dispatchRelayStatus(true);
      announceProfile();
      bootstrapWantedBoard();
      // Publish the current board as soon as the stream is live so friends can see it.
      publishBoardSnapshot();
    });
    source.addEventListener("error", () => {
      dispatchPresenceStatus({ mode: "relay", connected: false });
      dispatchRelayStatus(false);
      if (source.readyState !== EventSource.CLOSED) return;
      // The browser will not retry a CLOSED stream (bad token, dead relay): drop it and
      // recreate it ourselves with backoff.
      source.onopen = null;
      source.onerror = null;
      source.onmessage = null;
      try {
        source.close();
      } catch {
        /* already closed */
      }
      if (relayEvents === source) relayEvents = null;
      scheduleRelayReconnect();
    });
    source.addEventListener("presence", (event) => {
      try {
        upsertRemote(JSON.parse(event.data));
      } catch {
        /* malformed presence payload */
      }
    });
    source.addEventListener("board", onRelayBoard);
    source.addEventListener("chat", (event) => {
      try {
        handleChatData(JSON.parse(event.data));
      } catch {
        /* malformed chat payload */
      }
    });
  } catch {
    relayEvents = null;
    dispatchRelayStatus(false);
  } finally {
    relayConnecting = false;
  }
}

function cancelRelayRetry() {
  if (relayRetryTimer) window.clearTimeout(relayRetryTimer);
  relayRetryTimer = 0;
}

// EventSource only auto-reconnects while it is CONNECTING; once the browser gives up (CLOSED)
// the stream stays dead until something recreates it. Keep retrying at a capped delay for as
// long as a relay is configured: a long outage must not end live sync for the session.
function scheduleRelayReconnect() {
  if (relayRetryTimer) return;
  const relay = relayUrl();
  if (!relay) return;
  if (relayRetryCount >= RELAY_RETRY_MAX && !relayRetryWarned) {
    relayRetryWarned = true;
    window.dispatchEvent(
      new CustomEvent("mn:toast", {
        detail: {
          message: "Live sync lost the relay connection. Retrying in the background.",
        },
      })
    );
  }
  relayRetryUrl = relay;
  relayRetryCount += 1;
  const delay = Math.min(1000 * Math.min(relayRetryCount, 5), 5000);
  relayRetryTimer = window.setTimeout(() => {
    relayRetryTimer = 0;
    if (relayUrl() !== relayRetryUrl) return;
    if (relayEvents) return;
    relayConnect();
  }, delay);
}

function reconnectRelay() {
  pendingRemote = null;
  clearRemoteMembers();
  cancelRelayRetry();
  relayRetryCount = 0;
  // Content published to the previous relay does not count for the new one, but the last known
  // synced document is still a valid merge base: a transient outage must not turn a reconnect
  // into a whole-board overwrite of unsynced local edits.
  lastPublishedContent.clear();
  pendingBoardBaseRev.clear();
  // Remember the endpoint we are switching to so unrelated settings changes later compare
  // equal and do not tear the stream down again.
  connectedRelayUrl = relayUrl();
  connectedRelayToken = relayToken();
  if (relayEvents) dispatchRelayStatus(false);
  const source = relayEvents;
  relayEvents = null;
  try {
    source?.close();
  } catch {
    /* already closed */
  }
  relayConnect();
  // A connect was already in flight for the previous URL and will bail out; retry the new one.
  if (relayConnecting && !relayEvents) scheduleRelayReconnect();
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
    sessionStorage.setItem("mn.webTab", clientId);
  } catch {
    clientId = `tab-${Math.random().toString(36).slice(2)}`;
  }

  knownBoardIds = new Set((state.boards || []).map((entry) => entry.id).filter(Boolean));
  lastSyncedBoardId = state.board?.id || "";
  lastChatBoardId = state.board?.id || "";
  cursorBoardId = state.board?.id || "";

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
    // Existing boards are opened directly by deep-links.js. Only a board this device does not
    // have yet needs the wanted-board download flow; chasing every link event re-opens boards
    // from stale local copies.
    if ((state.boards || []).some((entry) => entry.id === boardId)) return;
    wantedBoardId = boardId;
    restartBootstrapRetry();
    void bootstrapBoard(boardId);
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
  window.addEventListener("pagehide", sendLeave);
  window.addEventListener("resize", invalidateViewportRect, { passive: true });
  subscribe((kind) => {
    if (kind === "boards" || kind === "board") {
      // The open board is always local, whichever notification this is: a transient board list
      // refresh that omits it must not look like a removal.
      const currentIds = currentBoardIds();
      if (kind === "boards") noteBoardList(currentIds);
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
      const boardId = state.board?.id || "";
      if (boardId !== cursorBoardId) {
        // World coordinates belong to the board they were taken on: never replay them under
        // another board id from the heartbeat.
        cursorBoardId = boardId;
        pendingPoint = null;
        lastSentPoint = null;
        if (pendingTimer) {
          window.clearTimeout(pendingTimer);
          pendingTimer = 0;
        }
      }
      if (boardId !== lastChatBoardId) {
        lastChatBoardId = boardId;
        chatSeen.clear();
        messagesEl?.replaceChildren();
      }
      renderMembers();
      if (boardId && boardId !== lastSyncedBoardId) {
        lastSyncedBoardId = boardId;
        // openBoard just reloaded this board from disk: a revision applied to the previous
        // in-memory copy must not make the relay's current snapshot look already seen.
        forgetBoardRev(boardId);
        void syncOpenedBoard(boardId);
      }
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
      (kind === "save" || kind === "board") &&
      pendingRemote &&
      !isEditing() &&
      !state.dirty
    ) {
      void processPendingRemote();
    }
    // A deferred board delete retries as soon as a save or board change leaves the board clean.
    if (
      (kind === "save" || kind === "board") &&
      pendingRemoval &&
      !removalBlocked(pendingRemoval.boardId)
    ) {
      void processPendingRemoval();
    }
  });
  window.addEventListener("mn:settings-changed", () => {
    // Reconnect only when the relay endpoint itself changed: theme, profile and other
    // settings must not tear down a healthy stream.
    if (relayUrl() !== connectedRelayUrl || relayToken() !== connectedRelayToken) reconnectRelay();
    if (!relayUrl()) clearRemoteMembers();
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
    // An explicit sync must publish even when the content did not change.
    publishBoardSnapshot({ force: true });
  });
  let heartbeatTicks = 0;
  window.setInterval(() => {
    heartbeatTicks += 1;
    const point = pendingPoint || lastSentPoint;
    // Re-announce the profile periodically, and every tick while there is no cursor to repeat,
    // so an idle friend stays listed in the members panel.
    if (heartbeatTicks % 6 === 0 || !point) announceProfile();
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
