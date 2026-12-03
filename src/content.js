// LexoScroll content script bootstrap.
//
// Normal pages: start the tracking engine with the page's readable text.
// PDF tabs (Chrome's built-in viewer): extensions can't draw inside that
// viewer or receive key presses from it, so instead show a small pill that
// opens the PDF in the LexoScroll reader on request. Nothing is redirected
// automatically; Chrome's viewer stays the default.

(() => {
  if (window.__lexoscrollLoaded) return;
  window.__lexoscrollLoaded = true;

  const S = globalThis.LexoShared;
  const isPdf = document.contentType === "application/pdf";

  if (isPdf) {
    setupPdfOffer();
    return;
  }
  if (!document.body || !(document.documentElement instanceof HTMLElement)) return;

  LexoEngine.init({
    kind: "web",
    progressKey: () => S.webProgressKey(location.href),
    topInset: stickyHeaderHeight,
  });

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    const res = LexoEngine.handleMessage(msg);
    if (res) sendResponse(res);
  });

  // Height of a fixed/sticky bar pinned to the top of the viewport, so the
  // cursor is never scrolled underneath it.
  function stickyHeaderHeight() {
    const now = Date.now();
    if (stickyHeaderHeight.at && now - stickyHeaderHeight.at < 2000) return stickyHeaderHeight.v;
    let v = 0;
    const xs = [0.25, 0.5, 0.75].map((f) => window.innerWidth * f);
    for (const x of xs) {
      let el = document.elementFromPoint(x, 4);
      while (el && el !== document.body && el !== document.documentElement) {
        const pos = getComputedStyle(el).position;
        if (pos === "fixed" || pos === "sticky") {
          const r = el.getBoundingClientRect();
          if (r.top <= 4 && r.height < window.innerHeight * 0.4) v = Math.max(v, r.bottom);
          break;
        }
        el = el.parentElement;
      }
    }
    stickyHeaderHeight.at = now;
    stickyHeaderHeight.v = v;
    return v;
  }

  // ---------------------------------------------------------------------
  function setupPdfOffer() {
    let pill = null;
    const url = location.href;

    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (msg && msg.type === "LEXO_STATUS") sendResponse({ ok: true, kind: "pdf-native" });
    });

    S.getSettings().then(async (settings) => {
      if (!settings.enabled || !settings.pdfOffer) return;
      const key = S.pdfProgressKey(url);
      const saved = (await chrome.storage.local.get(key))[key];
      const pct = saved && saved.n ? Math.round(((saved.c + 1) / saved.n) * 100) : 0;
      setTimeout(() => show(pct), 700);
    });

    chrome.storage.onChanged.addListener((changes) => {
      if ((changes.enabled && !changes.enabled.newValue) || (changes.pdfOffer && !changes.pdfOffer.newValue)) {
        if (pill) pill.remove();
      }
    });

    function show(pct) {
      if (pill) return;
      pill = document.createElement("lexoscroll-ui");
      pill.style.cssText = "all: initial; position: fixed; z-index: 2147483647; right: 22px; bottom: 22px;";
      const root = pill.attachShadow({ mode: "open" });
      root.innerHTML = `
        <style>
          .pill {
            display: flex; align-items: center; gap: 6px; padding: 6px;
            font: 500 13px/1.3 system-ui, -apple-system, "Segoe UI", sans-serif;
            color: #f4f1ea; background: rgba(24, 24, 27, 0.94);
            border: 1px solid rgba(255,255,255,0.1); border-radius: 14px;
            box-shadow: 0 10px 30px rgba(0,0,0,0.35);
            opacity: 0; transform: translateY(8px); transition: opacity .2s ease, transform .2s ease;
          }
          .pill.show { opacity: 1; transform: none; }
          button { font: inherit; border: 0; cursor: pointer; border-radius: 10px; }
          .go { display: flex; align-items: center; gap: 9px; padding: 8px 12px; background: #ffc107; color: #1d1a12; font-weight: 650; }
          .go:hover { background: #ffcd38; }
          .go small { font-weight: 500; opacity: .75; }
          .x { width: 30px; height: 30px; background: transparent; color: #a8a6a0; font-size: 17px; }
          .x:hover { background: rgba(255,255,255,0.1); color: #fff; }
        </style>
        <div class="pill">
          <button class="go" title="Open this PDF in the LexoScroll reader to track your place with the arrow keys">
            <span>Track this PDF with LexoScroll</span>${pct ? `<small>${pct}% read</small>` : ""}
          </button>
          <button class="x" title="Dismiss" aria-label="Dismiss">×</button>
        </div>`;
      root.querySelector(".go").addEventListener("click", () => {
        chrome.runtime.sendMessage({ type: "LEXO_OPEN_READER", url });
      });
      root.querySelector(".x").addEventListener("click", () => pill.remove());
      document.documentElement.appendChild(pill);
      requestAnimationFrame(() => requestAnimationFrame(() => root.querySelector(".pill").classList.add("show")));
    }
  }
})();
