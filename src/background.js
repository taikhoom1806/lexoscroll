// LexoScroll service worker: default settings, opening PDFs in the reader,
// and pruning old saved reading positions.

importScripts("shared.js");

const S = globalThis.LexoShared;

chrome.runtime.onInstalled.addListener(async () => {
  const existing = await chrome.storage.local.get(Object.keys(S.DEFAULTS));
  const toSet = {};
  for (const key of Object.keys(S.DEFAULTS)) {
    if (existing[key] === undefined) toSet[key] = S.DEFAULTS[key];
  }
  // Settings from the 0.x versions.
  const legacy = await chrome.storage.local.get(["highlightStyle"]);
  if (legacy.highlightStyle) {
    if (existing.style === undefined) toSet.style = legacy.highlightStyle === "darken" ? "dim" : "highlight";
    await chrome.storage.local.remove("highlightStyle");
  }
  if (Object.keys(toSet).length) await chrome.storage.local.set(toSet);
  prune();
});

chrome.runtime.onStartup.addListener(prune);

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg) return;
  if (msg.type === "LEXO_OPEN_READER") {
    const tabId = msg.tabId || (sender.tab && sender.tab.id);
    const url = msg.url || (sender.tab && sender.tab.url);
    if (tabId && url) chrome.tabs.update(tabId, { url: S.readerUrl(url) });
    sendResponse({ ok: true });
  }
});

// Keep only the most recently used reading positions.
async function prune() {
  const all = await chrome.storage.local.get(null);
  const entries = Object.entries(all).filter(([k]) => k.startsWith("progress:"));
  if (entries.length <= S.MAX_SAVED_PAGES) return;
  entries.sort((a, b) => (b[1].t || 0) - (a[1].t || 0));
  await chrome.storage.local.remove(entries.slice(S.MAX_SAVED_PAGES).map(([k]) => k));
}
