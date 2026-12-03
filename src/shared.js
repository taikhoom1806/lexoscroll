// LexoScroll shared constants and helpers.
// Loaded as a classic script by the content script, the PDF reader page and
// the popup, so everything here hangs off a single global.

(() => {
  if (globalThis.LexoShared) return;

  const DEFAULTS = {
    enabled: true, // master switch
    wpm: 300, // words per minute while a key is held
    pacing: true, // linger a little on punctuation and paragraph ends
    style: "highlight", // "highlight" | "dim" | "underline"
    color: "amber", // key of COLORS
    keys: { forward: "ArrowRight", backward: "ArrowLeft" },
    pdfOffer: true, // show the "read this PDF with LexoScroll" pill on PDF tabs
    focus: 55, // strength of the current-word highlight, 10-100 (%)
  };

  // [r, g, b] for each highlight colour.
  const COLORS = {
    amber: [255, 193, 7],
    green: [46, 204, 138],
    blue: [84, 160, 255],
    pink: [240, 98, 170],
  };

  const WPM_MIN = 60;
  const WPM_MAX = 1000;
  const MAX_SAVED_PAGES = 300;

  async function getSettings() {
    const stored = await chrome.storage.local.get(Object.keys(DEFAULTS));
    const s = { ...DEFAULTS, ...stored };
    s.keys = { ...DEFAULTS.keys, ...(stored.keys || {}) };
    if (!COLORS[s.color]) s.color = DEFAULTS.color;
    s.wpm = clampWpm(s.wpm);
    s.focus = clampFocus(s.focus);
    return s;
  }

  function clampFocus(v) {
    v = Number(v);
    if (!Number.isFinite(v)) v = DEFAULTS.focus;
    return Math.max(10, Math.min(100, Math.round(v)));
  }

  function clampWpm(v) {
    v = Number(v) || DEFAULTS.wpm;
    return Math.max(WPM_MIN, Math.min(WPM_MAX, Math.round(v)));
  }

  // Progress for a page is stored under one key per URL (hash stripped).
  function webProgressKey(href) {
    try {
      const u = new URL(href);
      u.hash = "";
      return "progress:" + u.href;
    } catch {
      return "progress:" + href;
    }
  }

  function pdfProgressKey(fileUrl) {
    return webProgressKey(fileUrl).replace(/^progress:/, "progress:pdf:");
  }

  function readerUrl(fileUrl) {
    return chrome.runtime.getURL("reader/reader.html") + "?file=" + encodeURIComponent(fileUrl);
  }

  function prettyKey(key) {
    const names = {
      ArrowRight: "→",
      ArrowLeft: "←",
      ArrowUp: "↑",
      ArrowDown: "↓",
      " ": "Space",
    };
    return names[key] || (key.length === 1 ? key.toUpperCase() : key);
  }

  globalThis.LexoShared = {
    DEFAULTS,
    COLORS,
    WPM_MIN,
    WPM_MAX,
    MAX_SAVED_PAGES,
    getSettings,
    clampWpm,
    clampFocus,
    webProgressKey,
    pdfProgressKey,
    readerUrl,
    prettyKey,
  };
})();
