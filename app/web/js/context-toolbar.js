// Contextual bottom toolbar: formatting for text cards, pen/eraser/move for the Draw tool.

import { icon } from "./icons.js";
import { toggleColorPicker, parseColorToHex } from "./color-picker.js";
import { getCard, SECTION_COLORS } from "./model.js";
import { checkpoint, markDirty, notify, state, subscribe } from "./store.js";
import { syncCardHeight, sanitizeHtml } from "./render.js";
import {
  downloadFont,
  fontStack,
  importFontFile,
  isFontAvailable,
  recentFonts,
  rememberFont,
  FONT_CATALOG,
} from "./fonts.js";

let bar = null;
let renderTimer = 0;
let fontDialog = null;

const FORMAT_BUTTONS = [
  { cmd: "bold", label: "B", title: "Bold" },
  { cmd: "italic", label: "I", title: "Italic" },
  { cmd: "underline", label: "U", title: "Underline" },
  { cmd: "strikeThrough", label: "S", title: "Strikethrough" },
  { cmd: "formatBlock", value: "pre", iconName: "code", title: "Code block" },
  { cmd: "insertUnorderedList", iconName: "listBullet", title: "Bullet list" },
  { cmd: "insertOrderedList", iconName: "listOrdered", title: "Numbered list" },
];

const DRAW_MODES = [
  { mode: "move", iconName: "pointer", title: "Move" },
  { mode: "pen", iconName: "draw", title: "Pen" },
  { mode: "pencil", iconName: "sketch", title: "Pencil" },
  { mode: "highlighter", iconName: "color", title: "Highlighter" },
  { mode: "eraser", iconName: "eraser", title: "Eraser" },
];

const TEXT_COLORS = [
  { name: "Default color", value: "" },
  { name: "Red", value: "#D64545" },
  { name: "Orange", value: "#E08A00" },
  { name: "Green", value: "#2F8F46" },
  { name: "Blue", value: "#2B6CB0" },
  { name: "Purple", value: "#7B4FB0" },
  { name: "Gray", value: "#6B7280" },
];

export function initContextToolbar() {
  bar = document.createElement("div");
  bar.className = "mn-context-bar";
  bar.hidden = true;
  document.body.append(bar);
  bar.addEventListener("pointerdown", (event) => {
    if (!event.target.closest("input, textarea")) event.preventDefault();
  });
  bar.addEventListener("click", onClick);
  subscribe(renderBar);
  document.addEventListener("focusin", (event) => {
    if (event.target.closest?.(".mn-note-text, .mn-heading-text, .mn-plain-text")) renderBar();
  });
  document.addEventListener("focusout", () => scheduleRender());
  document.addEventListener("selectionchange", () => scheduleRender());
  renderBar();
}

function scheduleRender() {
  clearTimeout(renderTimer);
  renderTimer = window.setTimeout(renderBar, 120);
}

function editableTarget() {
  const focused = document.activeElement?.closest?.(".mn-note-text, .mn-heading-text, .mn-plain-text");
  if (focused) return focused;
  return document.querySelector(
    ".mn-card.is-selected .mn-note-text, .mn-card.is-selected .mn-heading-text, .mn-card.is-selected .mn-plain-text"
  );
}

function renderBar() {
  if (!bar) return;
  // Only the text branch caches its HTML; any other branch invalidates the cache.
  const lastSignature = bar.dataset.signature || "";
  bar.dataset.signature = "";
  const sectionSelected = document.querySelector('.mn-card.is-selected[data-type="section"]');
  if (sectionSelected) {
    const card = getCard(state.board, sectionSelected.dataset.id);
    if (card) {
      bar.hidden = false;
      bar.innerHTML = `<span class="mn-context-group mn-section-colors">${SECTION_COLORS.map(
        (entry) =>
          `<button type="button" class="mn-context-btn mn-section-swatch${
            (card.sectionColor || "") === entry.color ? " is-active" : ""
          }" data-section-color="${entry.color}" title="${entry.name}" aria-label="${entry.name}" style="--section-swatch:${entry.color}"><span></span></button>`
      ).join("")}</span>
      <span class="mn-context-sep"></span>
      <button type="button" class="mn-context-btn mn-section-lock${
        card.positionLocked ? " is-active" : ""
      }" data-section-lock title="${card.positionLocked ? "Unlock position" : "Lock position"}" aria-label="${
        card.positionLocked ? "Unlock position" : "Lock position"
      }">${icon("lock", 16)}</button>`;
      return;
    }
  }
  const drawingSelected = document.querySelector('.mn-card.is-selected[data-type="drawing"]');
  if (state.tool === "draw" || drawingSelected) {
    bar.hidden = false;
    const mode = state.drawMode || "pen";
    const brush = ["pen", "pencil", "highlighter"].includes(mode);
    bar.innerHTML = `<span class="mn-context-group">${DRAW_MODES.map(
      (entry) =>
        `<button type="button" class="mn-context-btn${
          mode === entry.mode ? " is-active" : ""
        }" data-draw-mode="${entry.mode}" title="${entry.title}" aria-label="${entry.title}">${icon(
          entry.iconName,
          17
        )}</button>`
    ).join("")}</span>${
      brush
        ? `<span class="mn-context-sep"></span><span class="mn-context-group mn-context-colors">${TEXT_COLORS.map(
            (entry) =>
              `<button type="button" class="mn-context-swatch${
                (state.drawColor || "") === entry.value ? " is-active" : ""
              }${entry.value ? "" : " is-default"}" data-draw-color="${
                entry.value
              }" title="${entry.name}" aria-label="${entry.name}" style="--swatch:${
                entry.value || "currentColor"
              }"></button>`
          ).join("")}<button type="button" class="mn-context-color-custom${
            state.drawColor && !TEXT_COLORS.some((entry) => entry.value === state.drawColor) ? " is-active" : ""
          }" data-color-custom="draw" title="Custom color (RGB)" aria-label="Custom color"></button></span>`
        : ""
    }`;
    return;
  }
  const target = editableTarget();
  if (!target) {
    bar.hidden = true;
    bar.innerHTML = "";
    return;
  }
  bar.hidden = false;
  const cardEl = target.closest(".mn-card");
  const card = cardEl ? getCard(state.board, cardEl.dataset.id) : null;
  const size = Math.round(parseFloat(getComputedStyle(target).fontSize) || 13);
  // selectionchange fires on every caret move while typing; rebuilding the same toolbar HTML for
  // each one is wasted work, so skip when nothing the bar displays has changed.
  const signature = `${card?.id || ""}|${card?.fontFamily || ""}|${card?.fontSize || ""}|${card?.textColor || ""}|${size}`;
  if (lastSignature === signature) {
    bar.dataset.signature = signature;
    return;
  }
  bar.dataset.signature = signature;
  const family = card?.fontFamily ? safeStyleValue(card.fontFamily) : "";
  bar.innerHTML = `<span class="mn-context-group">${FORMAT_BUTTONS.map((entry) => {
    const content = entry.iconName ? icon(entry.iconName, 16) : entry.label;
    return `<button type="button" class="mn-context-btn mn-context-format" data-format="${entry.cmd}"${
      entry.value ? ` data-value="${entry.value}"` : ""
    } title="${entry.title}" aria-label="${entry.title}">${content}</button>`;
  }).join("")}</span>
  <span class="mn-context-sep"></span>
  <span class="mn-context-group mn-context-type">
    <button type="button" class="mn-context-btn mn-context-font" data-font-menu title="Font" aria-label="Font"${
      family ? ` style="font-family: '${family}'"` : ""
    }>Aa</button>
    <button type="button" class="mn-context-btn" data-font-size="-1" title="Smaller text" aria-label="Smaller text">A&minus;</button>
    <span class="mn-context-size" data-font-size-label>${size}</span>
    <button type="button" class="mn-context-btn" data-font-size="1" title="Larger text" aria-label="Larger text">A+</button>
  </span>
  <span class="mn-context-group mn-context-colors">${TEXT_COLORS.map(
    (entry) =>
      `<button type="button" class="mn-context-swatch${
        (card?.textColor || "") === entry.value ? " is-active" : ""
      }${entry.value ? "" : " is-default"}" data-text-color="${entry.value}" title="${
        entry.name
      }" aria-label="${entry.name}" style="--swatch:${entry.value || "currentColor"}"></button>`
  ).join("")}<button type="button" class="mn-context-color-custom${
    card?.textColor && !TEXT_COLORS.some((entry) => entry.value === card.textColor) ? " is-active" : ""
  }" data-color-custom="text" title="Custom color (RGB)" aria-label="Custom color"></button></span>`;
}

function safeStyleValue(value) {
  return String(value).replace(/[^a-zA-Z0-9 \-_]/g, "").trim();
}

function escapeText(value) {
  return String(value ?? "").replace(/[&<>"]/g, (char) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[char]
  );
}

function cardForTarget(target) {
  const cardEl = target?.closest(".mn-card");
  return cardEl ? getCard(state.board, cardEl.dataset.id) : null;
}

function applyTextStyle(target, card, changes, options = {}) {
  if (!target || !card) return;
  if (!options.skipCheckpoint) checkpoint();
  Object.assign(card, changes);
  // The edit session may have rebuilt the card while the font dialog was open, so resolve the
  // current element by id instead of trusting the stale reference.
  const el =
    document.querySelector(`.mn-card[data-id="${card.id}"] [data-field="text"]`) || target;
  if (changes.fontFamily) el.style.fontFamily = fontStack(changes.fontFamily);
  if (changes.textColor !== undefined) el.style.color = changes.textColor || "";
  if (changes.fontSize) {
    el.style.fontSize = `${changes.fontSize}px`;
    // The card styles ship fixed line-heights; scale them with the size or large text clips.
    el.style.lineHeight = `${Math.round(changes.fontSize * 1.35)}px`;
  }
  // "save" persists without re-rendering the board, so the edit session and the caret survive.
  markDirty("save");
  syncCardHeight(card);
}

function closeFontDialog() {
  fontDialog?.remove();
  fontDialog = null;
}

function openFontDialog() {
  if (fontDialog) {
    closeFontDialog();
    return;
  }
  const target = editableTarget();
  const card = cardForTarget(target);
  if (!target || !card) return;

  const el = document.createElement("div");
  el.className = "mn-font-dialog";
  el.innerHTML = `<div class="mn-font-panel" role="dialog" aria-label="Font">
    <div class="mn-font-head">
      <input type="search" class="mn-font-search" placeholder="Search fonts" aria-label="Search fonts">
      <button type="button" class="mn-font-import" data-font-import>Import font</button>
      <button type="button" class="mn-font-close" data-font-close aria-label="Close font picker">&times;</button>
    </div>
    <div class="mn-font-list"></div>
    <p class="mn-font-status" data-font-status hidden></p>
  </div>`;
  document.body.append(el);
  fontDialog = el;
  el.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.stopPropagation();
      closeFontDialog();
    }
  });
  // Keep the caret in the text while the user clicks dialog buttons; the search field still takes
  // focus on purpose.
  el.addEventListener("pointerdown", (event) => {
    if (!event.target.closest("input")) event.preventDefault();
  });

  const list = el.querySelector(".mn-font-list");
  const status = el.querySelector("[data-font-status]");
  const showStatus = (text) => {
    status.hidden = !text;
    status.textContent = text;
  };

  const renderList = () => {
    const query = el.querySelector(".mn-font-search").value.trim().toLowerCase();
    const families = FONT_CATALOG.filter((family) => family.toLowerCase().includes(query));
    const recent = recentFonts().filter(
      (family) => families.includes(family) && isFontAvailable(family)
    );
    const row = (family) => {
      const available = isFontAvailable(family);
      const current = (card.fontFamily || "") === family;
      return `<div class="mn-font-row${available ? "" : " is-locked"}${current ? " is-current" : ""}">
        <span class="mn-font-name"${
          available ? ` style="font-family: '${safeStyleValue(family)}'"` : ""
        }>${escapeText(family)}</span>
        ${
          available
            ? `<button type="button" class="mn-font-action" data-font-pick="${escapeText(
                family
              )}"${current ? " disabled" : ""}>${current ? "Current" : "Use"}</button>`
            : `<button type="button" class="mn-font-action" data-font-download="${escapeText(
                family
              )}">Download</button>`
        }
      </div>`;
    };
    list.innerHTML =
      (recent.length
        ? `<div class="mn-font-group">Recent</div>${recent.map(row).join("")}<div class="mn-font-group">All fonts</div>`
        : "") +
      families
        .filter((family) => !recent.includes(family))
        .map(row)
        .join("");
  };

  renderList();
  el.querySelector(".mn-font-search").addEventListener("input", renderList);

  el.addEventListener("click", async (event) => {
    if (event.target === el || event.target.closest("[data-font-close]")) {
      closeFontDialog();
      return;
    }
    const pick = event.target.closest("[data-font-pick]");
    if (pick) {
      applyTextStyle(target, card, { fontFamily: pick.dataset.fontPick });
      rememberFont(pick.dataset.fontPick);
      closeFontDialog();
      renderBar();
      return;
    }
    const download = event.target.closest("[data-font-download]");
    if (download) {
      const family = download.dataset.fontDownload;
      download.disabled = true;
      showStatus(`Downloading ${family}...`);
      try {
        await downloadFont(family);
        showStatus(`${family} is ready.`);
        renderList();
      } catch {
        showStatus(`Could not download ${family}. Check the connection or import the font file.`);
        download.disabled = false;
      }
      return;
    }
    if (event.target.closest("[data-font-import]")) {
      const input = document.createElement("input");
      input.type = "file";
      input.accept = ".ttf,.otf,.woff,.woff2";
      input.addEventListener("change", async () => {
        const file = input.files?.[0];
        if (!file) return;
        try {
          const family = await importFontFile(file);
          showStatus(`${family} imported.`);
          renderList();
        } catch {
          showStatus("That font file could not be read.");
        }
      });
      input.click();
    }
  });
}

function applyTextColor(value, options = {}) {
  const target = editableTarget();
  const card = cardForTarget(target);
  if (!target || !card) return;
  const selection = window.getSelection();
  const selected =
    selection &&
    selection.rangeCount &&
    !selection.isCollapsed &&
    target.contains(selection.anchorNode) &&
    target.contains(selection.focusNode);
  if (selected) {
    // Only the highlighted words change color: the color becomes an inline span that the
    // sanitizer keeps as a plain color declaration.
    if (options.checkpoint) checkpoint();
    target.focus();
    document.execCommand("styleWithCSS", false, true);
    document.execCommand("foreColor", false, value || getComputedStyle(target).color);
    card.text = target.innerText || "";
    card.html = sanitizeHtml(target.innerHTML);
    markDirty("save");
    syncCardHeight(card);
  } else {
    applyTextStyle(target, card, { textColor: value }, { skipCheckpoint: !options.checkpoint });
  }
  if (options.rerender !== false) renderBar();
}

function currentTextColor(target, card) {
  const selection = window.getSelection();
  if (selection && selection.rangeCount && target?.contains(selection.anchorNode)) {
    const node = selection.anchorNode;
    const el = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
    if (el) return parseColorToHex(getComputedStyle(el).color);
  }
  return parseColorToHex(card?.textColor || (target ? getComputedStyle(target).color : ""));
}

// The popover lives on <body>, so toolbar rebuilds while dragging cannot close it mid-pick.
function openCustomColor(kind, anchor) {
  if (kind === "draw") {
    toggleColorPicker({
      kindKey: "draw",
      anchor,
      initial: state.drawColor || "#26262b",
      presets: TEXT_COLORS.map((entry) => entry.value),
      onChange: (hex) => {
        state.drawColor = hex;
      },
      onClose: () => {
        notify("tool");
        renderBar();
      },
    });
    return;
  }
  const target = editableTarget();
  const card = cardForTarget(target);
  if (!target || !card) return;
  let checkpointed = false;
  toggleColorPicker({
    kindKey: "text",
    anchor,
    initial: currentTextColor(target, card),
    presets: TEXT_COLORS.map((entry) => entry.value),
    onChange: (hex) => {
      const first = !checkpointed;
      checkpointed = true;
      applyTextColor(hex, { rerender: false, checkpoint: first });
    },
    onClose: () => renderBar(),
  });
}

function onClick(event) {
  const sectionColor = event.target.closest("[data-section-color]");
  if (sectionColor) {
    const sectionEl = document.querySelector('.mn-card.is-selected[data-type="section"]');
    const card = sectionEl ? getCard(state.board, sectionEl.dataset.id) : null;
    if (card) {
      checkpoint();
      card.sectionColor = sectionColor.dataset.sectionColor;
      markDirty("board");
      renderBar();
    }
    return;
  }
  const sectionLock = event.target.closest("[data-section-lock]");
  if (sectionLock) {
    const sectionEl = document.querySelector('.mn-card.is-selected[data-type="section"]');
    const card = sectionEl ? getCard(state.board, sectionEl.dataset.id) : null;
    if (card) {
      checkpoint();
      card.positionLocked = !card.positionLocked;
      markDirty("board");
      renderBar();
    }
    return;
  }
  const customColor = event.target.closest("[data-color-custom]");
  if (customColor) {
    openCustomColor(customColor.dataset.colorCustom, customColor);
    return;
  }
  const drawColor = event.target.closest("[data-draw-color]");
  if (drawColor) {
    state.drawColor = drawColor.dataset.drawColor;
    notify("tool");
    renderBar();
    return;
  }
  const drawButton = event.target.closest("[data-draw-mode]");
  if (drawButton) {
    if (state.tool !== "draw") {
      state.tool = "draw";
      state.drawMode = drawButton.dataset.drawMode === "move" ? "move" : drawButton.dataset.drawMode;
      notify("tool");
    } else {
      state.drawMode = drawButton.dataset.drawMode;
      notify("tool");
    }
    renderBar();
    return;
  }
  const colorButton = event.target.closest("[data-text-color]");
  if (colorButton) {
    applyTextColor(colorButton.dataset.textColor, { checkpoint: true });
    return;
  }
  const sizeButton = event.target.closest("[data-font-size]");
  if (sizeButton) {
    const target = editableTarget();
    const card = cardForTarget(target);
    if (target && card) {
      const current = Math.round(parseFloat(getComputedStyle(target).fontSize) || 13);
      const next = Math.min(96, Math.max(8, current + Number(sizeButton.dataset.fontSize)));
      applyTextStyle(target, card, { fontSize: next });
      const label = bar.querySelector("[data-font-size-label]");
      if (label) label.textContent = String(next);
    }
    return;
  }
  const fontButton = event.target.closest("[data-font-menu]");
  if (fontButton) {
    openFontDialog();
    return;
  }
  const formatButton = event.target.closest("[data-format]");
  if (!formatButton) return;
  const target = editableTarget();
  if (!target) return;
  target.focus();
  document.execCommand(formatButton.dataset.format, false, formatButton.dataset.value || null);
  notify("save");
  scheduleRender();
}
