// Compact HSV colour picker used by the Color card and by the text, Draw and sketch colour
// controls. No title text: saturation/value square, vertical hue slider, hex field, RGB sliders,
// optional preset swatches, eyedropper, and backdrop/Escape to close.

import { icon } from "./icons.js";
import { captureWindow, hasTauri, hasWeb } from "./bridge.js";
import { openAppScreenPicker } from "./screen-color-picker.js";

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function normalizeHex(value) {
  let text = String(value || "").trim();
  if (!text.startsWith("#")) text = "#" + text;
  if (/^#[0-9a-f]{3}$/i.test(text)) {
    text = "#" + text.slice(1).split("").map((char) => char + char).join("");
  }
  return /^#[0-9a-f]{6}$/i.test(text) ? text.toUpperCase() : null;
}

function hexToRgb(hex) {
  const value = normalizeHex(hex) || "#000000";
  return {
    r: parseInt(value.slice(1, 3), 16),
    g: parseInt(value.slice(3, 5), 16),
    b: parseInt(value.slice(5, 7), 16),
  };
}

function rgbToHex(r, g, b) {
  return (
    "#" +
    [r, g, b]
      .map((channel) => Math.round(clamp(channel, 0, 255)).toString(16).padStart(2, "0"))
      .join("")
  ).toUpperCase();
}

function rgbToHsv({ r, g, b }) {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const delta = max - min;
  let hue = 0;
  if (delta) {
    if (max === rn) hue = ((gn - bn) / delta) % 6;
    else if (max === gn) hue = (bn - rn) / delta + 2;
    else hue = (rn - gn) / delta + 4;
    hue *= 60;
    if (hue < 0) hue += 360;
  }
  return { h: hue, s: max ? delta / max : 0, v: max };
}

function hsvToRgb(h, s, v) {
  const c = v * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = v - c;
  let r = 0;
  let g = 0;
  let b = 0;
  if (h < 60) [r, g, b] = [c, x, 0];
  else if (h < 120) [r, g, b] = [x, c, 0];
  else if (h < 180) [r, g, b] = [0, c, x];
  else if (h < 240) [r, g, b] = [0, x, c];
  else if (h < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  return { r: (r + m) * 255, g: (g + m) * 255, b: (b + m) * 255 };
}

export function parseColorToHex(value, fallback = "#26262B") {
  const text = String(value || "").trim();
  const rgb = text.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
  if (rgb) return rgbToHex(Number(rgb[1]), Number(rgb[2]), Number(rgb[3]));
  return normalizeHex(text) || normalizeHex(fallback) || "#26262B";
}

let activePicker = null;

export function closeColorPicker() {
  activePicker?.close();
}

// Toolbar triggers toggle: opening an already-open picker for the same kind closes it.
export function toggleColorPicker({ kindKey, anchor, initial, presets, onChange, onClose }) {
  if (activePicker && activePicker.kindKey === kindKey) {
    closeColorPicker();
    return false;
  }
  openColorPicker({ color: initial, anchor, onChange, onClose, presets, kindKey });
  return true;
}

export function openColorPicker({ color, anchor, onChange, onClose, presets, kindKey }) {
  if (activePicker) activePicker.close();
  const original = normalizeHex(color) || "#B262C0";
  const hsv = rgbToHsv(hexToRgb(original));
  let current = original;
  let closed = false;

  const rgbRows = ["r", "g", "b"]
    .map(
      (channel) =>
        `<label class="mn-color-rgb-row"><span>${channel.toUpperCase()}</span><input type="range" class="mn-color-range" data-role="rgb-${channel}" min="0" max="255" step="1" aria-label="${channel.toUpperCase()}"><output data-role="rgb-${channel}-out"></output></label>`
    )
    .join("");
  const presetHexes = [...new Set((presets || []).map((entry) => normalizeHex(entry)).filter(Boolean))];
  const presetsHtml = presetHexes.length
    ? `<div class="mn-color-presets">${presetHexes
        .map(
          (hex) =>
            `<button type="button" class="mn-color-swatch" data-preset="${hex}" title="${hex}" aria-label="${hex}" style="--swatch:${hex}"></button>`
        )
        .join("")}</div>`
    : "";

  const backdrop = document.createElement("div");
  backdrop.className = "mn-color-backdrop";
  const pop = document.createElement("div");
  pop.className = "mn-color-pop";
  pop.setAttribute("role", "dialog");
  pop.setAttribute("aria-label", "Colour picker");
  pop.innerHTML = `
    <div class="mn-color-main">
      <div class="mn-color-sv" data-role="sv">
        <span class="mn-color-sv-white"></span>
        <span class="mn-color-sv-black"></span>
        <span class="mn-color-sv-marker" data-role="sv-marker"></span>
      </div>
      <div class="mn-color-hue" data-role="hue"><span class="mn-color-hue-marker" data-role="hue-marker"></span></div>
    </div>
    <div class="mn-color-bottom">
      <input class="mn-color-hex" data-role="hex" maxlength="7" spellcheck="false" />
      <button type="button" class="mn-color-eyedrop" data-role="eyedrop" title="Pick a color from the screen" aria-label="Pick a color from the screen">${icon("eyedropper", 15)}</button>
    </div>
    <div class="mn-color-rgb">${rgbRows}</div>
    ${presetsHtml}`;
  document.body.append(backdrop, pop);

  const sv = pop.querySelector('[data-role="sv"]');
  const hue = pop.querySelector('[data-role="hue"]');
  const svMarker = pop.querySelector('[data-role="sv-marker"]');
  const hueMarker = pop.querySelector('[data-role="hue-marker"]');
  const hexInput = pop.querySelector('[data-role="hex"]');
  const eyedrop = pop.querySelector('[data-role="eyedrop"]');
  const rgbInputs = {
    r: pop.querySelector('[data-role="rgb-r"]'),
    g: pop.querySelector('[data-role="rgb-g"]'),
    b: pop.querySelector('[data-role="rgb-b"]'),
  };
  const rgbOutputs = {
    r: pop.querySelector('[data-role="rgb-r-out"]'),
    g: pop.querySelector('[data-role="rgb-g-out"]'),
    b: pop.querySelector('[data-role="rgb-b-out"]'),
  };
  const isLinuxDesktop = hasTauri && !hasWeb && /Linux/i.test(navigator.userAgent);
  const screenPickingUnavailable = !("EyeDropper" in window) && (isLinuxDesktop || !hasTauri);
  if (screenPickingUnavailable) {
    eyedrop.hidden = true;
  }

  function hexValue() {
    return rgbToHex(...Object.values(hsvToRgb(hsv.h, hsv.s, hsv.v)));
  }

  function paint(fireChange = true) {
    current = hexValue();
    const base = rgbToHex(...Object.values(hsvToRgb(hsv.h, 1, 1)));
    sv.style.setProperty("--picker-hue", base);
    svMarker.style.left = `${hsv.s * 100}%`;
    svMarker.style.top = `${(1 - hsv.v) * 100}%`;
    hueMarker.style.top = `${(hsv.h / 360) * 100}%`;
    hexInput.value = current;
    const rgbNow = hsvToRgb(hsv.h, hsv.s, hsv.v);
    for (const channel of ["r", "g", "b"]) {
      const input = rgbInputs[channel];
      if (!input) continue;
      input.value = String(Math.round(rgbNow[channel]));
      rgbOutputs[channel].textContent = String(Math.round(rgbNow[channel]));
      const low = { ...rgbNow, [channel]: 0 };
      const high = { ...rgbNow, [channel]: 255 };
      input.style.background = `linear-gradient(90deg, ${rgbToHex(low.r, low.g, low.b)}, ${rgbToHex(high.r, high.g, high.b)})`;
    }
    pop.querySelectorAll("[data-preset]").forEach((button) => {
      button.classList.toggle("is-active", button.dataset.preset === current);
    });
    if (fireChange) onChange?.(current);
  }

  function setFromHex(value) {
    const text = String(value || "").trim();
    const rgb = text.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
    const normalized = rgb
      ? rgbToHex(Number(rgb[1]), Number(rgb[2]), Number(rgb[3]))
      : normalizeHex(text);
    if (!normalized) return false;
    Object.assign(hsv, rgbToHsv(hexToRgb(normalized)));
    paint();
    return true;
  }

  function position() {
    const rect = anchor.getBoundingClientRect();
    const size = pop.getBoundingClientRect();
    const gap = 8;
    let left = rect.left - size.width - gap;
    if (left < 10) left = rect.right + gap;
    left = clamp(left, 10, window.innerWidth - size.width - 10);
    const top = clamp(
      rect.top + (rect.height - size.height) / 2,
      10,
      window.innerHeight - size.height - 10
    );
    pop.style.left = `${left}px`;
    pop.style.top = `${top}px`;
  }

  function close() {
    if (closed) return;
    closed = true;
    if (activePicker?.close === close) activePicker = null;
    backdrop.remove();
    pop.remove();
    window.removeEventListener("keydown", onKeyDown);
    onClose?.();
  }

  function onKeyDown(event) {
    if (event.key === "Escape") {
      event.preventDefault();
      close();
    } else if (event.key === "Enter" && document.activeElement === hexInput) {
      event.preventDefault();
      setFromHex(hexInput.value);
      close();
    }
  }

  function dragSquare(event) {
    const rect = sv.getBoundingClientRect();
    hsv.s = clamp((event.clientX - rect.left) / rect.width, 0, 1);
    hsv.v = 1 - clamp((event.clientY - rect.top) / rect.height, 0, 1);
    paint();
  }

  function dragHue(event) {
    const rect = hue.getBoundingClientRect();
    hsv.h = clamp((event.clientY - rect.top) / rect.height, 0, 1) * 360;
    paint();
  }

  function track(handler) {
    return (event) => {
      event.preventDefault();
      handler(event);
      const move = (moveEvent) => handler(moveEvent);
      const up = () => {
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", up);
      };
      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", up);
    };
  }

  sv.addEventListener("pointerdown", track(dragSquare));
  hue.addEventListener("pointerdown", track(dragHue));
  hexInput.addEventListener("input", () => {
    if (/^#?[0-9a-f]{6}$/i.test(hexInput.value.trim())) setFromHex(hexInput.value);
  });
  hexInput.addEventListener("change", () => {
    if (!setFromHex(hexInput.value)) hexInput.value = current;
  });
  hexInput.addEventListener("blur", () => {
    if (!setFromHex(hexInput.value)) hexInput.value = current;
  });
  for (const channel of ["r", "g", "b"]) {
    rgbInputs[channel]?.addEventListener("input", () => {
      const rgb = hsvToRgb(hsv.h, hsv.s, hsv.v);
      rgb[channel] = Number(rgbInputs[channel].value);
      Object.assign(hsv, rgbToHsv(rgb));
      paint();
    });
  }
  pop.querySelectorAll("[data-preset]").forEach((button) => {
    button.addEventListener("click", () => setFromHex(button.dataset.preset));
  });
  eyedrop.addEventListener("click", async () => {
    try {
      if ("EyeDropper" in window) {
        const result = await new window.EyeDropper().open();
        if (setFromHex(result?.sRGBHex)) close();
        return;
      }
      if (!hasTauri) return;
      const capture = await captureWindow();
      if (!capture?.data) return;
      openAppScreenPicker({
        capture,
        onPick: (hex) => {
          if (setFromHex(hex)) close();
        },
      });
    } catch {
      if (!hasTauri) return;
      try {
        const capture = await captureWindow();
        if (!capture?.data) return;
        openAppScreenPicker({
          capture,
          onPick: (hex) => {
            if (setFromHex(hex)) close();
          },
        });
      } catch {
        // The screen picker is not available on this platform.
      }
    }
  });
  backdrop.addEventListener("pointerdown", close);
  window.addEventListener("keydown", onKeyDown);
  activePicker = { kindKey, close };

  position();
  paint(false);
}
