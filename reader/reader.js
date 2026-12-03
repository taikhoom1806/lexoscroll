// LexoScroll PDF reader (opt-in).
//
// Chrome's built-in PDF viewer can't be highlighted by extensions, so when
// the reader asks for it, the PDF is shown here instead: pages are drawn
// with pdf.js and covered by pdf.js's own text layer (invisible text placed
// exactly over the glyphs). The tracking engine walks that text layer like
// any web page. "Open in Chrome viewer" goes straight back.

import * as pdfjsLib from "../pdfjs/build/pdf.min.mjs";

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL("../pdfjs/build/pdf.worker.min.mjs", import.meta.url).href;

const S = globalThis.LexoShared;
const fileUrl = new URLSearchParams(location.search).get("file");

const $ = (id) => document.getElementById(id);
const viewer = $("viewer");
const titleEl = $("docTitle");
const pageInput = $("pageInput");
const pageCountEl = $("pageCount");
const zoomLabel = $("zoomLabel");
const loadBar = $("loadBar");

const ZOOM_MIN = 0.4;
const ZOOM_MAX = 4;
const MAX_CANVAS_PIXELS = 16_000_000;

let pdf = null;
let pages = []; // { num, proxy, w, h, div, canvas, textLayer, textDiv, renderedScale, task }
let scale = 1;
let zoomMode = "auto"; // "auto" (fit width, capped) or a number
let currentPage = 1;
let myTabId = null;

// ---------------------------------------------------------------------
async function init() {
  $("nativeBtn").addEventListener("click", openNative);
  $("errorNative").addEventListener("click", openNative);
  $("zoomIn").addEventListener("click", () => zoomBy(1.15));
  $("zoomOut").addEventListener("click", () => zoomBy(1 / 1.15));
  zoomLabel.addEventListener("click", () => setZoom("auto"));
  pageInput.addEventListener("keydown", onPageInput);
  pageInput.addEventListener("focus", () => pageInput.select());
  window.addEventListener("wheel", onWheel, { passive: false });
  window.addEventListener("keydown", onZoomKeys, true);
  window.addEventListener("scroll", onScroll, { passive: true });
  window.addEventListener("resize", debounce(() => zoomMode === "auto" && setZoom("auto"), 150));

  const settings = await S.getSettings();
  $("keysHint").textContent =
    `Hold ${S.prettyKey(settings.keys.forward)} to read · Alt+click a word to start there`;

  if (!fileUrl) return fail("No PDF was specified.");
  const name = decodeURIComponent(fileUrl.split(/[?#]/)[0].split("/").pop() || "PDF");
  titleEl.textContent = name;
  document.title = `${name} · LexoScroll`;

  // Start the tracking engine right away so keys work while pages load.
  LexoEngine.init({
    kind: "pdf",
    pdfMode: true,
    skipVisibility: true,
    restoreOnLoad: false,
    progressKey: () => S.pdfProgressKey(fileUrl),
    getTextNodes: textLayerNodes,
    walkRoot: () => viewer,
    observeRoot: () => viewer,
    contentRoot: () => viewer,
    topInset: () => 48, // fixed toolbar
  });
  chrome.tabs.getCurrent((tab) => (myTabId = tab ? tab.id : null));
  chrome.runtime.onMessage.addListener(onRuntimeMessage);

  try {
    await load();
  } catch (err) {
    console.error("[LexoScroll] reader:", err);
    let msg = (err && err.message) || String(err);
    if (fileUrl.startsWith("file:")) {
      msg =
        "LexoScroll needs permission to read local files.\n" +
        "Open chrome://extensions, click Details on LexoScroll, and turn on “Allow access to file URLs”. Then reload this tab.";
    } else if (err && err.name === "PasswordException") {
      msg = "This PDF is password-protected.";
    }
    fail(msg);
  }
}

async function load() {
  const task = pdfjsLib.getDocument({
    url: fileUrl,
    cMapUrl: "../pdfjs/cmaps/",
    cMapPacked: true,
    standardFontDataUrl: "../pdfjs/standard_fonts/",
    isEvalSupported: false,
    enableXfa: false,
  });
  task.onProgress = ({ loaded, total }) => {
    if (total) setLoad((loaded / total) * 0.5);
  };
  task.onPassword = (update, reason) => {
    const pw = prompt(reason === pdfjsLib.PasswordResponses.INCORRECT_PASSWORD
      ? "Wrong password. Try again:"
      : "This PDF is password-protected. Password:");
    if (pw === null) task.destroy();
    else update(pw);
  };
  pdf = await task.promise;

  pdf.getMetadata().then(({ info }) => {
    const t = info && info.Title && String(info.Title).trim();
    if (t && t.length > 3 && !/^untitled|\.(pdf|docx?|tex)$/i.test(t)) {
      titleEl.textContent = t;
      document.title = `${t} · LexoScroll`;
    }
  }).catch(() => {});

  pageCountEl.textContent = pdf.numPages;

  // Page sizes first so the whole document is laid out at once.
  for (let num = 1; num <= pdf.numPages; num++) {
    const proxy = await pdf.getPage(num);
    const vp = proxy.getViewport({ scale: 1 });
    pages.push({ num, proxy, w: vp.width, h: vp.height });
  }
  scale = computeScale();
  for (const p of pages) buildPageShell(p);
  updateZoomLabel();
  observePages();

  // Text layers for every page (cheap compared to drawing), in order, so the
  // whole document is trackable and saved positions can be restored.
  for (const p of pages) {
    await renderTextLayer(p);
    setLoad(0.5 + (p.num / pages.length) * 0.5);
  }
  setLoad(1);
  LexoEngine.refresh();
  LexoEngine.restore();
}

// ---------------------------------------------------------------------
// Layout
// ---------------------------------------------------------------------
function computeScale() {
  if (zoomMode !== "auto") return zoomMode;
  const maxW = Math.max(...pages.map((p) => p.w));
  const avail = document.documentElement.clientWidth - 48;
  return clamp(Math.min(avail / maxW, 1.5), ZOOM_MIN, ZOOM_MAX);
}

function buildPageShell(p) {
  const div = document.createElement("div");
  div.className = "page";
  div.dataset.page = p.num;
  sizePage(p, div);

  const textDiv = document.createElement("div");
  textDiv.className = "textLayer";

  const num = document.createElement("span");
  num.className = "num";
  num.textContent = p.num;

  div.append(textDiv, num);
  viewer.appendChild(div);
  p.div = div;
  p.textDiv = textDiv;
}

function sizePage(p, div = p.div) {
  div.style.width = `${Math.floor(p.w * scale)}px`;
  div.style.height = `${Math.floor(p.h * scale)}px`;
  div.style.setProperty("--scale-factor", scale);
}

async function renderTextLayer(p) {
  const viewport = p.proxy.getViewport({ scale });
  p.textLayer = new pdfjsLib.TextLayer({
    textContentSource: p.proxy.streamTextContent({ includeMarkedContent: true, disableNormalization: true }),
    container: p.textDiv,
    viewport,
  });
  try {
    await p.textLayer.render();
  } catch (err) {
    console.warn(`[LexoScroll] text layer for page ${p.num} failed:`, err);
  }
}

// ---------------------------------------------------------------------
// Canvas rendering (only near the viewport)
// ---------------------------------------------------------------------
let renderQueue = [];
let rendering = false;

function observePages() {
  const near = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        const p = pages[+e.target.dataset.page - 1];
        p.near = e.isIntersecting;
        if (p.near) queueRender(p);
      }
    },
    { rootMargin: "1200px 0px" }
  );
  const far = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) freeCanvas(pages[+e.target.dataset.page - 1]);
      }
    },
    { rootMargin: "5000px 0px" }
  );
  for (const p of pages) {
    near.observe(p.div);
    far.observe(p.div);
  }
}

function queueRender(p) {
  if (p.renderedScale === scale || renderQueue.includes(p)) return;
  renderQueue.push(p);
  pump();
}

async function pump() {
  if (rendering) return;
  rendering = true;
  while (renderQueue.length) {
    // Visible pages first.
    renderQueue.sort((a, b) => distance(a) - distance(b));
    const p = renderQueue.shift();
    if (!p.near || p.renderedScale === scale) continue;
    await renderCanvas(p);
  }
  rendering = false;
}

function distance(p) {
  const r = p.div.getBoundingClientRect();
  return Math.abs(r.top + r.height / 2 - window.innerHeight / 2);
}

async function renderCanvas(p) {
  const target = scale;
  const viewport = p.proxy.getViewport({ scale: target });
  let ratio = window.devicePixelRatio || 1;
  const px = viewport.width * viewport.height * ratio * ratio;
  if (px > MAX_CANVAS_PIXELS) ratio *= Math.sqrt(MAX_CANVAS_PIXELS / px);

  const canvas = document.createElement("canvas");
  canvas.width = Math.floor(viewport.width * ratio);
  canvas.height = Math.floor(viewport.height * ratio);
  const ctx = canvas.getContext("2d", { alpha: false });

  try {
    p.task = p.proxy.render({
      canvasContext: ctx,
      viewport,
      transform: ratio !== 1 ? [ratio, 0, 0, ratio, 0, 0] : undefined,
    });
    await p.task.promise;
  } catch (err) {
    if (err && err.name !== "RenderingCancelledException") console.warn(`[LexoScroll] page ${p.num}:`, err);
    return;
  } finally {
    p.task = null;
  }
  if (target !== scale) return; // zoom changed while drawing
  if (p.canvas) p.canvas.replaceWith(canvas);
  else p.div.prepend(canvas);
  p.canvas = canvas;
  p.renderedScale = target;
}

function freeCanvas(p) {
  if (p.task) p.task.cancel();
  if (p.canvas) {
    p.canvas.width = p.canvas.height = 0;
    p.canvas.remove();
    p.canvas = null;
  }
  p.renderedScale = null;
}

// ---------------------------------------------------------------------
// Zoom
// ---------------------------------------------------------------------
function zoomBy(f) {
  setZoom(clamp(Math.round(scale * f * 100) / 100, ZOOM_MIN, ZOOM_MAX));
}

function setZoom(mode) {
  if (!pages.length) return;
  zoomMode = mode;
  const next = computeScale();
  if (Math.abs(next - scale) < 0.001) return updateZoomLabel();

  // Keep the same spot of the same page under the top of the window.
  const anchor = pageAtY(60);
  const r = anchor ? anchor.div.getBoundingClientRect() : null;
  const frac = r ? (60 - r.top) / r.height : 0;

  scale = next;
  for (const p of pages) {
    if (p.task) p.task.cancel();
    sizePage(p);
    if (p.textLayer) p.textLayer.update({ viewport: p.proxy.getViewport({ scale }) });
    p.renderedScale = p.canvas ? -1 : null; // keep the old bitmap (stretched) until redrawn
  }
  if (anchor) {
    const nr = anchor.div.getBoundingClientRect();
    window.scrollBy(0, nr.top + frac * nr.height - 60);
  }
  updateZoomLabel();
  renderQueue = pages.filter((p) => p.near);
  pump();
}

function updateZoomLabel() {
  zoomLabel.textContent = `${Math.round(scale * 100)}%`;
  zoomLabel.title = zoomMode === "auto" ? "Fit to width" : "Click to fit to width";
}

function onWheel(e) {
  if (!e.ctrlKey) return;
  e.preventDefault();
  zoomBy(e.deltaY < 0 ? 1.1 : 1 / 1.1);
}

function onZoomKeys(e) {
  if (!(e.ctrlKey || e.metaKey)) return;
  if (e.key === "=" || e.key === "+") zoomBy(1.15);
  else if (e.key === "-") zoomBy(1 / 1.15);
  else if (e.key === "0") setZoom("auto");
  else return;
  e.preventDefault();
}

// ---------------------------------------------------------------------
// Page indicator / jump
// ---------------------------------------------------------------------
const onScroll = throttle(() => {
  const p = pageAtY(window.innerHeight / 2);
  if (p && p.num !== currentPage) {
    currentPage = p.num;
    if (document.activeElement !== pageInput) pageInput.value = p.num;
  }
}, 100);

function pageAtY(y) {
  for (const p of pages) {
    const r = p.div.getBoundingClientRect();
    if (r.bottom + 7 >= y) return p;
  }
  return pages[pages.length - 1];
}

function onPageInput(e) {
  if (e.key === "Enter") {
    const n = clamp(parseInt(pageInput.value, 10) || 1, 1, pages.length);
    pageInput.value = n;
    pages[n - 1].div.scrollIntoView({ block: "start" });
    window.scrollBy(0, -56);
    pageInput.blur();
  } else if (e.key === "Escape") {
    pageInput.value = currentPage;
    pageInput.blur();
  }
  e.stopPropagation();
}

// ---------------------------------------------------------------------
// Misc
// ---------------------------------------------------------------------
function onRuntimeMessage(msg, _sender, sendResponse) {
  // The popup addresses reader tabs by id (extension pages don't get
  // chrome.tabs.sendMessage), so ignore messages meant for other tabs.
  if (!msg || msg.target === undefined || msg.target !== myTabId) return;
  const res = LexoEngine.handleMessage(msg);
  if (res) sendResponse({ ...res, kind: "pdf-reader", fileUrl });
}

// Every text node of every rendered text layer, in page order.
function textLayerNodes() {
  const out = [];
  for (const p of pages) {
    if (!p.textDiv) continue;
    const w = document.createTreeWalker(p.textDiv, NodeFilter.SHOW_TEXT);
    let t;
    while ((t = w.nextNode())) if (/\S/.test(t.data)) out.push(t);
  }
  return out;
}

function openNative() {
  if (fileUrl) location.href = fileUrl;
}

function fail(msg) {
  setLoad(1);
  $("errorText").textContent = msg;
  $("errorBox").hidden = false;
  $("errorNative").hidden = !fileUrl;
}

function setLoad(f) {
  loadBar.querySelector("i").style.width = `${Math.round(f * 100)}%`;
  loadBar.classList.toggle("done", f >= 1);
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function debounce(fn, ms) {
  let t = 0;
  return (...a) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...a), ms);
  };
}

function throttle(fn, ms) {
  let last = 0;
  let t = 0;
  return () => {
    const now = Date.now();
    clearTimeout(t);
    if (now - last >= ms) {
      last = now;
      fn();
    } else {
      t = setTimeout(() => {
        last = Date.now();
        fn();
      }, ms);
    }
  };
}

init();
