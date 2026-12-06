// Font catalog and runtime font registration. Fonts beyond the bundled ones are downloaded on
// demand from Google Fonts or imported by the user as a font file; both are stored as data URLs in
// localStorage so they keep working offline and inside the Tauri webview.

export const BUILTIN_FONTS = [
  "Plus Jakarta Sans",
  "DM Sans",
  "Playfair Display",
  "Space Mono",
  "Georgia",
];

// 100 families offered in the font picker. Entries are only usable once the font is downloaded or
// imported; the dialog marks the rest with a Download action.
export const FONT_CATALOG = [
  "Roboto", "Open Sans", "Lato", "Montserrat", "Oswald", "Raleway", "Poppins", "Merriweather",
  "Ubuntu", "Nunito", "Playfair Display", "Lora", "PT Serif", "PT Sans", "Source Sans 3",
  "Source Serif 4", "Inter", "Work Sans", "Rubik", "Karla", "Barlow", "Manrope", "DM Sans",
  "Plus Jakarta Sans", "Space Mono", "Fira Sans", "Fira Code", "JetBrains Mono", "IBM Plex Sans",
  "IBM Plex Serif", "IBM Plex Mono", "Roboto Mono", "Roboto Slab", "Inconsolata", "Crimson Text",
  "Crimson Pro", "EB Garamond", "Libre Baskerville", "Bitter", "Cabin", "Catamaran", "Chivo",
  "Comfortaa", "Courgette", "Dancing Script", "Domine", "Exo 2", "Fjalla One", "Frank Ruhl Libre",
  "Great Vibes", "Heebo", "Hind", "Josefin Sans", "Jost", "Kanit", "Kaushan Script",
  "Libre Franklin", "Lobster", "Maven Pro", "Mukta", "Noto Sans", "Noto Serif", "Nunito Sans",
  "Orbitron", "Pacifico", "Permanent Marker", "Philosopher", "Prompt", "Quicksand", "Rajdhani",
  "Righteous", "Roboto Condensed", "Sacramento", "Saira", "Satisfy", "Shadows Into Light", "Signika",
  "Slabo 27px", "Spectral", "Teko", "Titillium Web", "Ubuntu Mono", "Varela Round", "Vollkorn",
  "Yanone Kaffeesatz", "Zilla Slab", "Space Grotesk", "Outfit", "Sora", "Epilogue",
  "Bricolage Grotesque", "Instrument Serif", "Fraunces", "Geist", "Onest", "Schibsted Grotesk",
  "Hanken Grotesk", "Gabarito", "Archivo", "Anton", "Georgia",
];

const STORAGE_KEY = "ky.fonts";
const RECENT_KEY = "ky.fonts.recent";
const RECENT_LIMIT = 6;

export function recentFonts() {
  try {
    const parsed = JSON.parse(localStorage.getItem(RECENT_KEY) || "[]");
    return Array.isArray(parsed) ? parsed.filter((family) => typeof family === "string") : [];
  } catch {
    return [];
  }
}

export function rememberFont(family) {
  if (!family) return;
  const recent = [family, ...recentFonts().filter((entry) => entry !== family)].slice(0, RECENT_LIMIT);
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(recent));
  } catch {
    /* private mode */
  }
}

function storedFonts() {
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]");
    return Array.isArray(parsed) ? parsed.filter((entry) => entry?.family && entry?.dataUrl) : [];
  } catch {
    return [];
  }
}

function saveStoredFonts(fonts) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(fonts));
  } catch {
    /* storage full: the font stays usable for this session only */
  }
}

const registered = new Set(BUILTIN_FONTS);

async function registerFont(family, dataUrl) {
  if (!family || !dataUrl || registered.has(family)) return;
  try {
    const face = new FontFace(family, `url(${dataUrl})`);
    await face.load();
    document.fonts.add(face);
    registered.add(family);
  } catch {
    /* a broken font file must not break the app */
  }
}

for (const entry of storedFonts()) {
  registerFont(entry.family, entry.dataUrl);
}

export function availableFonts() {
  return FONT_CATALOG.filter((family) => registered.has(family));
}

export function isFontAvailable(family) {
  return registered.has(family);
}

export function fontStack(family) {
  if (!family) return "var(--mn-font-body)";
  // Resolve the body fallback now: a var() reference inside an inline font-family is dropped by
  // the CSSOM, which made the chosen font silently not apply until the next reload.
  const fallback = getComputedStyle(document.documentElement)
    .getPropertyValue("--mn-font-body")
    .trim();
  return `"${family}", ${fallback || "sans-serif"}`;
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

function cleanFamilyName(fileName) {
  const stem = String(fileName || "Custom font").replace(/\.[^.]+$/, "");
  return stem
    .replace(/[-_]+(regular|italic|bold|light|medium|semibold|black|thin|variable)$/i, "")
    .replace(/[-_]+/g, " ")
    .trim() || "Custom font";
}

export async function importFontFile(file) {
  const dataUrl = await blobToDataUrl(file);
  const family = cleanFamilyName(file.name);
  await registerFont(family, dataUrl);
  if (!registered.has(family)) throw new Error("The font file could not be read.");
  const fonts = storedFonts().filter((entry) => entry.family !== family);
  fonts.push({ family, dataUrl });
  saveStoredFonts(fonts);
  return family;
}

export async function downloadFont(family) {
  const query = encodeURIComponent(family).replace(/%20/g, "+");
  const cssUrl = `https://fonts.googleapis.com/css2?family=${query}&display=swap`;
  const css = await (await fetch(cssUrl)).text();
  // Google serves one @font-face per unicode-range and latin comes last, so taking the first URL
  // would download a subset without basic Latin glyphs.
  const blocks = css.split("@font-face").slice(1);
  const latin = blocks.find((block) => /unicode-range:[^;]*U\+0000/i.test(block)) || blocks[0] || css;
  const match = latin.match(/url\((https:[^)]+\.woff2)\)/);
  if (!match) throw new Error("No downloadable file was found for this font.");
  const response = await fetch(match[1]);
  if (!response.ok) throw new Error("The font download failed.");
  const dataUrl = await blobToDataUrl(await response.blob());
  await registerFont(family, dataUrl);
  if (!registered.has(family)) throw new Error("The downloaded font could not be loaded.");
  const fonts = storedFonts().filter((entry) => entry.family !== family);
  fonts.push({ family, dataUrl });
  saveStoredFonts(fonts);
  return family;
}
