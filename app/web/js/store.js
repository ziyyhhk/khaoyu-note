// Application state, undo history and persistence scheduling.

import * as bridge from "./bridge.js";
import { createCard, getCard, layoutColumns, migrateLegacyKanban, newBoardDoc, uid, welcomeBoard } from "./model.js";
import { applyTheme as applyDocumentTheme, readStoredTheme, storeTheme } from "./theme.js";

export const state = {
  board: null,
  boards: [],
  selection: new Set(),
  view: { x: 0, y: 0, zoom: 1 },
  tool: "select",
  connectionSelection: null,
  theme: "light",
  editing: null,
  dirty: false,
  viewDirty: false,
  saveState: "saved", // saved | saving | unsaved | error | conflict
  conflict: null,
  baseUpdatedAt: null,
  loaded: false,
  readOnly: false,
};

function viewStorageKey(boardId) {
  return "ky.view." + boardId;
}

function readStoredView(boardId) {
  try {
    const parsed = JSON.parse(localStorage.getItem(viewStorageKey(boardId)) || "null");
    return parsed && Number.isFinite(Number(parsed.zoom)) ? parsed : null;
  } catch {
    return null;
  }
}

function storeView(boardId, view) {
  if (!boardId || !view) return;
  try {
    localStorage.setItem(
      viewStorageKey(boardId),
      JSON.stringify({ x: Number(view.x) || 0, y: Number(view.y) || 0, zoom: Number(view.zoom) || 1 })
    );
  } catch {
    /* private mode */
  }
}

// The viewport is written from the pan/zoom path, which runs once per frame. localStorage is a
// synchronous write, so keep the latest view in memory and persist it once the gesture pauses.
const VIEW_STORE_MS = 250;
let viewStoreTimer = 0;
let viewStorePending = null;

function scheduleViewStore(boardId, view) {
  if (!boardId || !view) return;
  viewStorePending = { boardId, view };
  if (viewStoreTimer) return;
  viewStoreTimer = setTimeout(flushViewStore, VIEW_STORE_MS);
}

function flushViewStore() {
  clearTimeout(viewStoreTimer);
  viewStoreTimer = 0;
  const pending = viewStorePending;
  viewStorePending = null;
  if (pending) storeView(pending.boardId, pending.view);
}

const subscribers = new Set();
export function subscribe(fn) {
  subscribers.add(fn);
  return () => subscribers.delete(fn);
}
export function notify(kind = "board") {
  // Viewport is a per-device preference. Keeping it out of the board row avoids multi-window
  // write conflicts when the same board is open on a desktop and a phone/tunnel at once.
  if (kind === "view" && state.loaded && state.board) {
    state.viewDirty = false;
    scheduleViewStore(state.board.id, state.view);
  }
  for (const fn of subscribers) {
    try {
      fn(kind);
    } catch (error) {
      console.error("[store] subscriber failed", error);
    }
  }
}

// ------------------------------------------------------------------ history

export const history = { past: [], future: [] };

export function checkpoint() {
  if (!state.board) return;
  history.past.push(JSON.stringify(state.board));
  if (history.past.length > 120) history.past.shift();
  history.future.length = 0;
  notify("history");
}

function restoreHistory() {
  const board = state.board;
  if (!board) return;
  state.selection = new Set();
  state.editing = null;
  layoutColumns(board);
  state.view = readStoredView(board.id) || state.view;
  notify("board");
  notify("view");
  notify("history");
  scheduleSave();
}

export function undo() {
  if (!history.past.length || !state.board) return;
  history.future.push(JSON.stringify(state.board));
  state.board = JSON.parse(history.past.pop());
  restoreHistory();
}

export function redo() {
  if (!history.future.length || !state.board) return;
  history.past.push(JSON.stringify(state.board));
  state.board = JSON.parse(history.future.pop());
  restoreHistory();
}

export function canUndo() {
  return history.past.length > 0;
}
export function canRedo() {
  return history.future.length > 0;
}

// ---------------------------------------------------------------- selections

export function selectedCards() {
  if (!state.board) return [];
  return state.board.cards.filter((card) => state.selection.has(card.id));
}

export function setSelection(ids) {
  state.selection = new Set(ids);
  notify("selection");
}

export function toggleSelection(id) {
  if (state.selection.has(id)) state.selection.delete(id);
  else state.selection.add(id);
  notify("selection");
}

export function clearSelection() {
  if (!state.selection.size) return;
  state.selection.clear();
  notify("selection");
}

// ------------------------------------------------------------------ saving

let saveTimer = 0;
let retryTimer = 0;
let retryDelay = 1000;
let saveInFlight = false;
let resetInProgress = false;

// Autosave is intentionally aggressive. Web/localStorage builds persist a board on a short throttle
// even while the user keeps typing; desktop keeps a small idle window before its SQLite write.
const IDLE_SAVE_MS = bridge.hasWeb ? 80 : 250;
const MAX_RETRY_DELAY = 30000;

export function markDirty(kind = "board") {
  if (!state.board || state.readOnly) return;
  state.board.updatedAt = Date.now();
  state.dirty = true;
  scheduleSave();
  notify(kind);
}

export function scheduleSave() {
  if (resetInProgress || !state.board || state.readOnly) return;
  state.dirty = true;
  if (!autoSaveEnabled()) {
    state.saveState = "unsaved";
    notify("save");
    return;
  }
  state.saveState = "saving";
  notify("save");
  // Both remote team boards and browser-localStorage boards save on a short throttle even while the
  // user keeps typing. Keep an already scheduled save instead of resetting it on every keystroke.
  // Returning before clearTimeout matters: clearing the pending timer and then returning would
  // leave no save scheduled at all, so the board would stay dirty until blur or a board switch.
  if (bridge.hasWeb && saveTimer) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = 0;
    saveNow();
  }, IDLE_SAVE_MS);
}

function autoSaveEnabled() {
  try {
    const raw = localStorage.getItem("ky.settings");
    if (!raw) return true;
    return JSON.parse(raw).autoUpdateOpenDocuments !== false;
  } catch {
    return true;
  }
}

function clearRetry() {
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = 0;
  }
}

function scheduleRetry() {
  if (retryTimer) return;
  retryTimer = setTimeout(() => {
    retryTimer = 0;
    saveNow();
  }, retryDelay);
  retryDelay = Math.min(retryDelay * 2, MAX_RETRY_DELAY);
}

function isConflict(error) {
  const text = String((error && error.message) || error || "");
  return text.startsWith("conflict:") || text.includes("conflict:");
}

function dispatchConflict(conflict) {
  window.dispatchEvent(
    new CustomEvent("mn:save-conflict", {
      detail: { boardId: conflict.boardId, title: conflict.title, doc: conflict.doc },
    })
  );
}

// Called by the destructive reset flows before the native/web database is wiped. The in-memory
// board must not be written back by an autosave or beforeunload handler during the reload.
export function prepareForReset() {
  resetInProgress = true;
  clearTimeout(saveTimer);
  clearTimeout(retryTimer);
  clearTimeout(viewStoreTimer);
  saveTimer = 0;
  retryTimer = 0;
  viewStoreTimer = 0;
  viewStorePending = null;
  state.dirty = false;
  state.viewDirty = false;
  state.conflict = null;
  state.board = null;
  state.boards = [];
  state.selection = new Set();
  state.editing = null;
  state.loaded = false;
}

export async function saveNow() {
  if (resetInProgress || !state.board || state.readOnly) return;
  flushViewStore();
  if (state.conflict) {
    // Keep asking the user to resolve the conflict instead of overwriting either version.
    // A pan or zoom alone must not interrupt them with a dialog; that view is simply not saved.
    if (state.dirty) dispatchConflict(state.conflict);
    else state.viewDirty = false;
    return;
  }
  if (!state.dirty && !state.viewDirty) return;
  if (saveInFlight) {
    // A change arrived while a save was running; retry shortly instead of dropping it.
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = 0;
      saveNow();
    }, 500);
    return;
  }
  saveInFlight = true;
  clearTimeout(saveTimer);
  saveTimer = 0;
  const hadContentChanges = state.dirty;
  state.dirty = false;
  state.viewDirty = false;
  const snapshot = JSON.stringify(state.board);
  const boardId = state.board.id;
  const base = Number.isFinite(state.baseUpdatedAt) ? state.baseUpdatedAt : null;
  try {
    const updatedAt = await bridge.saveBoard(boardId, snapshot, base);
    if (typeof updatedAt === "number" && Number.isFinite(updatedAt)) {
      state.baseUpdatedAt = updatedAt;
    }
    retryDelay = 1000;
    clearRetry();
    state.viewDirty = false;
    state.saveState = state.dirty ? "saving" : "saved";
    window.dispatchEvent(
      new CustomEvent("mn:board-saved", { detail: { boardId, board: state.board } })
    );
  } catch (error) {
    console.error("[store] save failed", error);
    if (isConflict(error)) {
      if (!hadContentChanges && !state.dirty) {
        // Only the viewport was being flushed, so there is nothing worth interrupting the user for.
        state.viewDirty = false;
        state.saveState = "saved";
      } else {
        state.dirty = true;
        state.saveState = "conflict";
        state.conflict = {
          boardId,
          title: state.board && state.board.title ? state.board.title : "Untitled board",
          doc: snapshot,
        };
        dispatchConflict(state.conflict);
      }
    } else {
      state.dirty = true;
      state.saveState = "error";
      scheduleRetry();
    }
  } finally {
    saveInFlight = false;
    notify("save");
  }
}

// Lets panels (and tests) know a write is still running before they close, reload or export.
export function isSaveInFlight() {
  return saveInFlight;
}

/// Resolve a write conflict without losing either version: load the newer document from disk,
/// or keep the local document as a separate board.
export async function resolveSaveConflict(mode, conflictOverride = null) {
  const conflict = conflictOverride || state.conflict;
  if (!conflict) return;
  state.conflict = null;
  state.saveState = "saved";
  notify("save");
  if (mode === "copy") {
    let local;
    try {
      local =
        state.board && state.board.id === conflict.boardId
          ? JSON.parse(JSON.stringify(state.board))
          : JSON.parse(conflict.doc);
    } catch {
      local = JSON.parse(conflict.doc);
    }
    local.id = uid("b");
    local.title = `${local.title || "Untitled board"} (copy)`;
    local.parentId = null;
    local.createdAt = Date.now();
    local.updatedAt = Date.now();
    local.trash = [];
    try {
      await bridge.saveBoard(local.id, JSON.stringify(local), null);
      markBoardOwned(local.id);
    } catch (error) {
      console.error("[store] could not save the conflict copy", error);
      state.saveState = "error";
      notify("save");
      window.dispatchEvent(
        new CustomEvent("mn:toast", {
          detail: { message: "Could not save a copy; your edits are still in memory" },
        })
      );
      return;
    }
    state.dirty = false;
    clearTimeout(saveTimer);
    clearRetry();
    await openBoard(local.id, { flush: false });
    window.dispatchEvent(
      new CustomEvent("mn:toast", { detail: { message: "Your version was saved as a copy" } })
    );
    return;
  }
  state.dirty = false;
  clearTimeout(saveTimer);
  clearRetry();
  await openBoard(conflict.boardId, { flush: false });
}

// ------------------------------------------------------------- remote sync

// Id of the card whose editor is open, or "" when nothing is being edited. The presence layer
// uses it to keep in-progress text alive when a remote board snapshot arrives.
export function editingCardId() {
  return state.editing?.id || "";
}

export function boardSnapshotUpdatedAt() {
  return Number(state.board?.updatedAt) || 0;
}

/// Apply a board document received from the relay (or another window). While a card is being
/// edited its local version wins over the incoming one, so keystrokes that have not been saved
/// yet are not thrown away by an incoming snapshot. The base revision is cleared because the
/// merged document no longer matches the revision the relay just sent; the relay revision layer
/// is the shared-board consistency model, so the next local save must not raise a false conflict.
export async function applyRemoteBoard(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return false;
  if (!state.board || data.id !== state.board.id) return false;
  const editingId = editingCardId();
  if (editingId && Array.isArray(data.cards)) {
    const localCard = getCard(state.board, editingId);
    const incomingCard = getCard(data, editingId);
    if (localCard && incomingCard) {
      const preserved = JSON.parse(JSON.stringify(localCard));
      const index = data.cards.indexOf(incomingCard);
      if (index >= 0) data.cards[index] = preserved;
      if (JSON.stringify(preserved) !== JSON.stringify(incomingCard)) state.dirty = true;
    }
  }
  state.board = data;
  state.baseUpdatedAt = null;
  // The remote document replaced the local timeline: undo must not restore a pre-merge board and
  // republish it over the friend's applied change.
  history.past.length = 0;
  history.future.length = 0;
  notify("board");
  notify("view");
  notify("history");
  return true;
}

// ------------------------------------------------------------------ boards

export async function refreshBoards() {
  state.boards = await bridge.listBoards();
  notify("boards");
}

/// Pick a board that can actually be opened: a root project first, never a trashed or nested board.
export function firstOpenableBoard() {
  const roots = state.boards.filter((board) => !board.parentId && !board.trashedAt);
  return roots.find((board) => !board.archivedAt) || roots[0] || state.boards.find((board) => !board.trashedAt) || null;
}

// ------------------------------------------------------------ board ownership

// Boards created on this device are tagged so presence can tell them apart from boards that were
// downloaded or opened from somewhere else. The list is per browser, stored as a JSON array.
const OWNED_BOARDS_KEY = "ky.ownedBoards";

function readOwnedBoards() {
  try {
    const parsed = JSON.parse(localStorage.getItem(OWNED_BOARDS_KEY) || "[]");
    return Array.isArray(parsed) ? parsed.filter((id) => typeof id === "string" && id) : [];
  } catch {
    return [];
  }
}

export function markBoardOwned(id) {
  if (!id) return;
  try {
    const owned = readOwnedBoards();
    if (owned.includes(id)) return;
    owned.push(id);
    localStorage.setItem(OWNED_BOARDS_KEY, JSON.stringify(owned));
  } catch {
    /* private mode */
  }
}

export function isBoardOwned(id) {
  if (!id) return false;
  return readOwnedBoards().includes(id);
}

function applyTheme(theme) {
  state.theme = theme;
  applyDocumentTheme(theme);
  storeTheme(theme, { key: "ky.theme" });
  notify("theme");
}

export function setTheme(theme) {
  // Theme is a global appearance preference: it is stored once for the app and must not be
  // written into the board document, otherwise switching boards changes the theme.
  applyTheme(theme);
}

// Every openBoard call gets a generation. Async work checks it after each await so a slower,
// older load can never overwrite the board the user clicked last.
let openBoardGeneration = 0;

export async function openBoard(id, { flush = true } = {}) {
  const generation = ++openBoardGeneration;
  if (state.conflict) {
    // A conflict is unresolved; do not abandon the unsaved local version silently.
    dispatchConflict(state.conflict);
    return null;
  }
  if (flush && state.board && state.board.id !== id) {
    // Flush pending edits so the board we leave is consistent on disk (and visible to panels).
    await saveNow();
    if (generation !== openBoardGeneration) return null;
    if (state.conflict) {
      dispatchConflict(state.conflict);
      return null;
    }
    if (state.saveState === "error") {
      window.dispatchEvent(
        new CustomEvent("mn:toast", {
          detail: { message: "Could not save the current board; staying here to retry" },
        })
      );
      return null;
    }
  }
  const raw = await bridge.loadBoard(id);
  if (generation !== openBoardGeneration) return null;
  let doc = null;
  if (raw) {
    try {
      doc = JSON.parse(raw);
    } catch (error) {
      console.error("[store] corrupt board", error);
    }
  }
  if (!doc) {
    // Never materialise a phantom board from a missing id: board cards, notifications and stale URLs
    // can point at a board that no longer exists, and silently creating "Untitled board" polluted the
    // local workspace list. Fall back to another board (or the welcome board) instead.
    console.warn("[store] board not found", id);
    if (typeof window !== "undefined") {
      window.dispatchEvent(
        new CustomEvent("mn:toast", { detail: { message: "That board no longer exists" } })
      );
    }
    const fallback = state.boards.find(
      (board) => board.id !== id && !board.trashedAt && !board.archivedAt
    );
    if (fallback) return openBoard(fallback.id, { flush: false });
    return createBoard("Home", { withWelcome: true });
  }
  if (!Array.isArray(doc.trash)) doc.trash = [];
  if (migrateLegacyKanban(doc)) {
    doc.updatedAt = Date.now();
  }
  state.board = doc;
  state.readOnly = false;
  // Legacy builds stored a theme per board. Ignore it: the global preference above wins, so a
  // board saved in the past cannot flip the theme when it is opened.
  layoutColumns(doc);
  state.view = readStoredView(doc.id) || doc.view || { x: 0, y: 0, zoom: 1 };
  state.selection = new Set();
  state.editing = null;
  state.loaded = true;
  state.saveState = "saved";
  state.conflict = null;
  state.dirty = false;
  state.baseUpdatedAt = Number.isFinite(doc.updatedAt) ? doc.updatedAt : null;
  retryDelay = 1000;
  clearRetry();
  clearTimeout(saveTimer);
  saveTimer = 0;
  localStorage.setItem("ky.lastBoard", doc.id);
  localStorage.setItem("ky.lastLocalBoard", doc.id);
  notify("board");
  notify("view");
  notify("history");
  state.viewDirty = false;
  await refreshBoards();
  if (generation !== openBoardGeneration) return null;
  return doc;
}

export async function createBoard(title = "Untitled board", { withWelcome = false } = {}) {
  const doc = withWelcome ? welcomeBoard() : newBoardDoc(title);
  if (!withWelcome) doc.title = title;
  if (withWelcome) {
    const boardCard = doc.cards.find((card) => card.type === "board");
    if (boardCard) {
      const child = newBoardDoc("Examples board", doc.id);
      const childHeading = createCard("heading", 120, 100, { text: "Examples board" });
      childHeading.w = 320;
      const childNote = createCard("note", 120, 200, {
        text: "Nested boards keep related cards together. Open this board from its card anytime.",
      });
      childNote.w = 320;
      childNote.h = 110;
      child.cards.push(childHeading, childNote);
      child.view = { x: 40, y: -10, zoom: 1 };
      await bridge.saveBoard(child.id, JSON.stringify(child));
      markBoardOwned(child.id);
      boardCard.boardId = child.id;
    }
  }
  await bridge.saveBoard(doc.id, JSON.stringify(doc), null);
  markBoardOwned(doc.id);
  state.board = doc;
  state.selection = new Set();
  state.editing = null;
  layoutColumns(doc);
  state.view = doc.view || { x: 0, y: 0, zoom: 1 };
  state.loaded = true;
  state.saveState = "saved";
  state.conflict = null;
  state.dirty = false;
  state.baseUpdatedAt = Number.isFinite(doc.updatedAt) ? doc.updatedAt : null;
  retryDelay = 1000;
  clearRetry();
  clearTimeout(saveTimer);
  saveTimer = 0;
  localStorage.setItem("ky.lastBoard", doc.id);
  notify("board");
  notify("view");
  notify("history");
  state.viewDirty = false;
  await refreshBoards();
  return doc;
}

export async function removeBoard(id, options = {}) {
  const { openNext = true } = options;
  const remainingRoots = state.boards.filter(
    (board) => board.id !== id && !board.parentId && !board.trashedAt && !board.archivedAt
  );
  if (!remainingRoots.length) {
    window.dispatchEvent(
      new CustomEvent("mn:toast", {
        detail: { message: "Keep at least one local board in Local storage" },
      })
    );
    return;
  }
  const wasOpen = state.board && state.board.id === id;
  if (wasOpen && state.conflict) {
    dispatchConflict(state.conflict);
    return;
  }
  if (wasOpen) {
    // Flush first, then detach, so the next openBoard cannot write the deleted board back to disk.
    await saveNow();
    if (state.conflict) {
      dispatchConflict(state.conflict);
      return;
    }
    if (state.saveState === "error") {
      window.dispatchEvent(
        new CustomEvent("mn:toast", {
          detail: { message: "Could not save this board before deleting it; try again" },
        })
      );
      return;
    }
    state.board = null;
    state.dirty = false;
  }
  await bridge.deleteBoard(id);
  state.baseUpdatedAt = null;
  state.conflict = null;
  await refreshBoards();
  if (state.board && state.board.id === id) {
    state.board = null;
  }
  if (!state.board && openNext) {
    const next = firstOpenableBoard();
    if (next) await openBoard(next.id);
    else await createBoard("Home", { withWelcome: true });
  }
}

export function initTheme() {
  applyTheme(readStoredTheme({ key: "ky.theme", fallback: "light" }));
}

export async function exportCurrentBoard() {
  if (!state.board) return null;
  const json = JSON.stringify(state.board, null, 2);
  return bridge.exportBoard(json);
}
