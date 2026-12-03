// LexoScroll tracking engine.
//
// Turns a list of DOM text nodes into word tokens and moves a reading cursor
// through them while the reader holds the forward/backward key. Words behind
// the cursor are marked "read"; backing up un-marks them. Everything is drawn
// with the CSS Custom Highlight API, so the page's DOM is never modified.
//
// Hosts:
//   - src/content.js on normal web pages (text found by src/detect.js)
//   - reader/reader.js in the PDF reader (text from pdf.js text layers)
//
// Keys while reading (forward/backward are configurable):
//   hold →        sweep forward at the chosen pace (tap = one word)
//   hold ←        sweep backward, un-marking words
//   Shift+→ / ←   jump to the next / previous sentence
//   + / −         faster / slower
//   Esc           pause (marks stay; → resumes)
//   Alt+click     put the cursor on any word

(() => {
  if (globalThis.LexoEngine) return;

  const S = globalThis.LexoShared;
  const HOLD_DELAY = 250; // ms between the first tap-step and continuous sweeping
  const WPM_STEP = 20;
  const SENTENCE_END = /[.!?…]["'”’)\]]*$/;
  const CLAUSE_END = /[,;:—–]["'”’)\]]*$/;
  const ABBREV = /^(?:e\.g|i\.e|etc|vs|al|fig|figs|eq|eqs|ref|refs|sec|ch|no|vol|pp|cf|approx|resp|mr|mrs|ms|dr|prof|st|jr|sr|[a-z])\.$/i;

  let host = null;
  let settings = { ...S.DEFAULTS };
  let alive = true;

  // Tokens: { sn, so, en, eo, read, range, brk }
  //   sn/so = start node/offset, en/eo = end node/offset (a word may span
  //   several text nodes, e.g. "<b>impor</b>tant"); brk = ends a block.
  let tokens = [];
  let nodeTokens = new Map(); // Text node -> token indices touching it
  let built = false;
  let method = null;
  let contentRoot = null;
  const extraNodes = new Set(); // text the reader Alt+clicked outside detection

  let cursor = -1;
  let active = false;
  let saved = null; // saved progress for this page, prefetched
  let progressKey = null;
  let lastHref = location.href;

  let readHL = null;
  let curHL = null;
  let styleEl = null;
  let darkPage = false;

  const hold = { dir: 0, keys: new Set(), timer: 0, raf: 0, last: 0, acc: 0 };
  let observer = null;
  let rebuildTimer = 0;
  let saveTimer = 0;
  let scrollCache = new WeakMap();

  const supported = typeof CSS !== "undefined" && "highlights" in CSS && typeof Highlight === "function";

  // ======================================================================
  // Setup
  // ======================================================================
  async function init(h) {
    if (host) return;
    host = h;
    settings = await S.getSettings();
    progressKey = host.progressKey();

    if (supported) {
      readHL = new Highlight();
      curHL = new Highlight();
      readHL.priority = 1;
      curHL.priority = 2;
      if (settings.enabled) registerHighlights();
    }
    styleEl = document.createElement("style");
    styleEl.id = "lexoscroll-style";
    (document.head || document.documentElement).appendChild(styleEl);
    applyStyle();

    chrome.storage.onChanged.addListener(onStorageChanged);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keydown", onKeyDownStart, false);
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("click", onClick, true);
    window.addEventListener("blur", stopHold);
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) {
        stopHold();
        saveNow();
      }
    });
    window.addEventListener("pagehide", saveNow);

    await loadSaved();
    if (saved && settings.enabled && host.restoreOnLoad !== false) {
      // Show the reader where they were as soon as the page settles.
      idle(() => {
        if (cursor >= 0 || !alive) return;
        ensureBuilt();
        if (restoreSaved()) {
          ui.show(`You were ${percent()}% through`, `Press ${S.prettyKey(settings.keys.forward)} to continue`, 4500);
        }
      });
    }
  }

  function idle(fn) {
    if ("requestIdleCallback" in window) requestIdleCallback(fn, { timeout: 1500 });
    else setTimeout(fn, 300);
  }

  function registerHighlights() {
    if (!supported) return;
    CSS.highlights.set("lexo-read", readHL);
    CSS.highlights.set("lexo-current", curHL);
  }

  function unregisterHighlights() {
    if (!supported) return;
    CSS.highlights.delete("lexo-read");
    CSS.highlights.delete("lexo-current");
  }

  // The extension was reloaded/updated while this page stayed open: chrome.*
  // calls now throw. Go quiet instead of spamming errors.
  function checkAlive() {
    if (!alive) return false;
    try {
      if (chrome.runtime && chrome.runtime.id) return true;
    } catch {}
    alive = false;
    stopHold();
    active = false;
    window.removeEventListener("keydown", onKeyDown, true);
    window.removeEventListener("keydown", onKeyDownStart, false);
    window.removeEventListener("keyup", onKeyUp, true);
    window.removeEventListener("click", onClick, true);
    ui.hide();
    return false;
  }

  function onStorageChanged(changes, area) {
    if (area !== "local") return;
    let touched = false;
    for (const k of Object.keys(S.DEFAULTS)) {
      if (changes[k]) {
        settings[k] = changes[k].newValue;
        touched = true;
      }
    }
    if (!touched) return;
    settings.keys = { ...S.DEFAULTS.keys, ...(settings.keys || {}) };
    settings.wpm = S.clampWpm(settings.wpm);
    applyStyle();
    if (changes.enabled) {
      if (settings.enabled) registerHighlights();
      else {
        pause(true);
        unregisterHighlights();
      }
    }
    if (active) ui.update();
  }

  // ======================================================================
  // Building tokens
  // ======================================================================
  function ensureBuilt() {
    if (host.kind === "web" && location.href !== lastHref) onUrlChanged();
    if (!built) build(false);
    return tokens.length > 0;
  }

  function onUrlChanged() {
    // Single-page app navigated: this is effectively a new page.
    saveNow();
    lastHref = location.href;
    progressKey = host.progressKey();
    stopHold();
    active = false;
    cursor = -1;
    tokens = [];
    nodeTokens = new Map();
    extraNodes.clear();
    built = false;
    if (readHL) readHL.clear();
    if (curHL) curHL.clear();
    saved = null;
    loadSaved();
  }

  function build(preserve = true) {
    const snap = preserve && built ? snapshot() : null;
    let nodes;
    if (host.kind === "web") {
      const res = LexoDetect.findReadable(document);
      nodes = res.nodes;
      method = res.method;
      for (const n of [...extraNodes]) if (!n.isConnected) extraNodes.delete(n);
      if (extraNodes.size) nodes = mergeInDocOrder(nodes, extraNodes);
    } else {
      nodes = host.getTextNodes();
      method = host.kind;
    }
    tokenize(nodes);
    built = true;
    contentRoot = host.contentRoot ? host.contentRoot() : computeContentRoot();
    needsGrowth.prev = contentRoot && contentRoot.textContent ? contentRoot.textContent.length : 0;
    darkPage = detectDarkPage();
    applyStyle();
    if (snap) restoreSnapshot(snap);
    startObserver();
  }

  function mergeInDocOrder(nodes, extra) {
    const set = new Set(nodes);
    for (const n of extra) set.add(n);
    const out = [];
    const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let t;
    while ((t = w.nextNode())) if (set.has(t)) out.push(t);
    return out;
  }

  function isSpace(c) {
    return (
      c <= 32 || c === 160 || (c >= 0x2000 && c <= 0x200b) || c === 0x2028 ||
      c === 0x2029 || c === 0x202f || c === 0x205f || c === 0x3000 || c === 0xfeff
    );
  }

  // One walk over the content in document order. A word may continue across
  // text nodes (inline formatting) but never across a block boundary, a <br>,
  // or text that detection left out.
  function tokenize(nodes) {
    tokens = [];
    nodeTokens = new Map();
    scrollCache = new WeakMap();
    if (readHL) readHL.clear();
    if (curHL) curHL.clear();
    if (!nodes.length) return;

    const include = new Set(nodes);
    const visible = new Map();
    const isVisible = (el) => {
      if (host.skipVisibility) return true;
      let v = visible.get(el);
      if (v !== undefined) return v;
      v = el.checkVisibility
        ? el.checkVisibility({ opacityProperty: true, visibilityProperty: true })
        : el.getClientRects().length > 0;
      if (v) {
        const r = el.getBoundingClientRect();
        if (r.width <= 1 && r.height <= 1) v = false;
      }
      visible.set(el, v);
      return v;
    };

    const blockOf = host.kind === "web" ? LexoDetect.blockOf : (el) => el.closest(".textLayer");
    let cur = null;
    let prevBlock = null;
    let prevSup = false;
    let brRun = 0;

    const flush = () => {
      if (cur) {
        tokens.push(cur);
        cur = null;
      }
    };
    const blockBreak = () => {
      flush();
      if (tokens.length) tokens[tokens.length - 1].brk = true;
    };

    // Walk from the common ancestor of all nodes so <br>s and excluded text
    // between included nodes are seen.
    const root = host.walkRoot ? host.walkRoot() : document.body;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, {
      acceptNode(n) {
        if (n.nodeType === 1) {
          const tag = n.tagName;
          if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT" || tag === "TEMPLATE") return NodeFilter.FILTER_REJECT;
          return tag === "BR" ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    });

    let n;
    while ((n = walker.nextNode())) {
      if (n.nodeType === 1) {
        // <br>: ends a word; two in a row (<br><br>) end a paragraph.
        if (++brRun >= 2) blockBreak();
        else flush();
        continue;
      }
      if (/\S/.test(n.data)) brRun = 0;
      if (!include.has(n) || !isVisible(n.parentElement)) {
        if (/\S/.test(n.data)) flush(); // excluded text separates words
        continue;
      }
      const block = blockOf(n.parentElement);
      if (prevBlock && block !== prevBlock) blockBreak();
      prevBlock = block;
      // Footnote markers and exponents are their own "word": "made¹" -> "made" "1".
      const sup = !!n.parentElement.closest("sup, sub");
      if (sup !== prevSup) flush();
      prevSup = sup;

      const text = n.data;
      for (let i = 0; i < text.length; i++) {
        if (isSpace(text.charCodeAt(i))) {
          flush();
        } else if (!cur) {
          cur = { sn: n, so: i, en: n, eo: i + 1, read: false, range: null, rRange: null, rKind: null, brk: false };
        } else {
          cur.en = n;
          cur.eo = i + 1;
        }
      }
    }
    flush();
    if (tokens.length) tokens[tokens.length - 1].brk = true;

    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
      addNodeToken(t.sn, i);
      if (t.en !== t.sn) addNodeToken(t.en, i);
    }
  }

  function addNodeToken(node, i) {
    let list = nodeTokens.get(node);
    if (!list) nodeTokens.set(node, (list = []));
    if (list[list.length - 1] !== i) list.push(i);
  }

  function computeContentRoot() {
    if (!tokens.length) return document.body;
    const r = document.createRange();
    r.setStart(tokens[0].sn, 0);
    r.setEnd(tokens[tokens.length - 1].en, 0);
    let el = r.commonAncestorContainer;
    if (el.nodeType !== 1) el = el.parentElement;
    return el || document.body;
  }

  function detectDarkPage() {
    if (host.pdfMode || !tokens.length) return false;
    try {
      const mid = tokens[Math.floor(tokens.length / 2)].sn.parentElement;
      const m = getComputedStyle(mid).color.match(/[\d.]+/g);
      if (!m) return false;
      const [r, g, b] = m.map(Number);
      return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255 > 0.6; // light text => dark page
    } catch {
      return false;
    }
  }

  // Keep cursor and marks across a rebuild by matching (node, offset).
  function snapshot() {
    const read = new Map();
    for (const t of tokens) {
      if (!t.read) continue;
      let set = read.get(t.sn);
      if (!set) read.set(t.sn, (set = new Set()));
      set.add(t.so);
    }
    const c = tokens[cursor];
    return { read, cur: c ? { node: c.sn, off: c.so } : null, idx: cursor };
  }

  function restoreSnapshot(snap) {
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
      const set = snap.read.get(t.sn);
      if (set && set.has(t.so)) setRead(i, true);
    }
    let idx = -1;
    if (snap.cur && snap.cur.node.isConnected) idx = tokenAt(snap.cur.node, snap.cur.off);
    if (idx < 0 && snap.idx >= 0 && tokens.length) idx = Math.min(snap.idx, tokens.length - 1);
    cursor = -1;
    if (idx >= 0) moveCursor(idx, false);
  }

  // ---------- Watch for content changes (lazy loading, SPAs, PDF pages) ----------
  function startObserver() {
    if (observer) return;
    const target = host.observeRoot ? host.observeRoot() : document.body;
    if (!target) return;
    observer = new MutationObserver(onMutations);
    observer.observe(target, { childList: true, subtree: true, characterData: true });
  }

  function onMutations(muts) {
    if (!built) return;
    let relevant = false;
    for (const m of muts) {
      if (m.type === "characterData") {
        if (nodeTokens.has(m.target)) relevant = true;
      } else {
        for (const n of m.removedNodes) {
          if (n.nodeType === 3 ? nodeTokens.has(n) : n.nodeType === 1 && (n.textContent || "").trim()) {
            relevant = true;
            break;
          }
        }
        if (!relevant && contentRoot && contentRoot.contains(m.target)) {
          for (const n of m.addedNodes) {
            if ((n.textContent || "").trim().length > 20) {
              relevant = true;
              break;
            }
          }
        }
      }
      if (relevant) break;
    }
    if (relevant) scheduleRebuild();
  }

  function scheduleRebuild() {
    clearTimeout(rebuildTimer);
    rebuildTimer = setTimeout(() => {
      if (hold.dir) return scheduleRebuild(); // never rebuild mid-sweep
      if (host.kind === "web") {
        // Only bother if tracked text actually went away or new text arrived.
        const lost = tokens.some((t, i) => i % 25 === 0 && !t.sn.isConnected);
        if (!lost && tokens.length && !needsGrowth()) return;
      }
      build(true);
      if (active || cursor >= 0) ui.update();
    }, host.kind === "web" ? 800 : 400);
  }

  function needsGrowth() {
    // Cheap check: does the content area now hold noticeably more text?
    const len = (contentRoot && contentRoot.textContent ? contentRoot.textContent.length : 0);
    const prev = needsGrowth.prev || 0;
    needsGrowth.prev = len;
    return !prev || len > prev * 1.05 + 40;
  }

  // ======================================================================
  // Token helpers
  // ======================================================================
  function rangeOf(i) {
    const t = tokens[i];
    if (!t.range) {
      const r = document.createRange();
      try {
        r.setStart(t.sn, Math.min(t.so, t.sn.length));
        r.setEnd(t.en, Math.min(t.eo, t.en.length));
      } catch {}
      t.range = r;
    }
    return t.range;
  }

  function textOf(i) {
    const t = tokens[i];
    if (!t) return "";
    if (t.sn === t.en) return t.sn.data.slice(t.so, t.eo);
    return rangeOf(i).toString();
  }

  function rectOf(i) {
    const rects = rangeOf(i).getClientRects();
    return rects.length ? rects[0] : null;
  }

  // Token containing (node, offset), or the nearest one in that node.
  function tokenAt(node, offset) {
    const list = nodeTokens.get(node);
    if (!list || !list.length) return -1;
    let best = list[0];
    let bestDist = Infinity;
    for (const i of list) {
      const t = tokens[i];
      const start = t.sn === node ? t.so : 0;
      const end = t.en === node ? t.eo : node.length;
      if (offset >= start && offset <= end) return i;
      const d = offset < start ? start - offset : offset - end;
      if (d < bestDist) {
        bestDist = d;
        best = i;
      }
    }
    return best;
  }

  function isSentenceEnd(i) {
    const t = tokens[i];
    if (!t) return true;
    if (t.brk) return true;
    const w = textOf(i);
    return SENTENCE_END.test(w) && !ABBREV.test(w.replace(/["'”’)\]]+$/, ""));
  }

  // How long to linger on word i, relative to one plain word.
  function dwell(i) {
    if (!settings.pacing || !tokens[i]) return 1;
    const w = textOf(i);
    let m = 1;
    if (tokens[i].brk) m = 2.2;
    else if (isSentenceEnd(i)) m = 1.9;
    else if (CLAUSE_END.test(w)) m = 1.35;
    if (w.length > 9) m *= 1.15;
    return m;
  }

  function percent() {
    if (!tokens.length || cursor < 0) return 0;
    return Math.round(((cursor + 1) / tokens.length) * 100);
  }

  // ======================================================================
  // Cursor movement and marks
  // ======================================================================
  function setRead(i, v) {
    const t = tokens[i];
    if (!t || t.read === v) return;
    t.read = v;
    syncRead(i);
    if (i > 0) syncRead(i - 1);
  }

  // A read word's highlight runs on through the gap to the next word when
  // that one is read too, so the trail reads as one continuous band rather
  // than a row of separate boxes.
  function syncRead(i) {
    if (!readHL) return;
    const t = tokens[i];
    const next = tokens[i + 1];
    const want = !t.read ? null : next && next.read && !t.brk ? "joined" : "word";
    if (t.rKind === want) return;
    if (t.rRange) readHL.delete(t.rRange);
    t.rRange = null;
    t.rKind = want;
    if (!want) return;
    if (want === "word") {
      t.rRange = rangeOf(i);
    } else {
      const r = document.createRange();
      try {
        r.setStart(t.sn, Math.min(t.so, t.sn.length));
        r.setEnd(next.sn, Math.min(next.so, next.sn.length));
      } catch {
        t.rKind = "word";
        t.rRange = rangeOf(i);
        readHL.add(t.rRange);
        return;
      }
      t.rRange = r;
    }
    readHL.add(t.rRange);
  }

  function moveCursor(i, follow = true) {
    if (!tokens.length) return;
    i = Math.max(0, Math.min(tokens.length - 1, i));
    cursor = i;
    setRead(i, true);
    if (curHL) {
      curHL.clear();
      curHL.add(rangeOf(i));
    }
    if (follow) followCursor();
    scheduleSave();
  }

  // Returns false when there is nowhere further to go.
  function stepOnce(dir) {
    if (dir > 0) {
      if (cursor >= tokens.length - 1) {
        ui.show("End of text", "", 2500);
        return false;
      }
      moveCursor(cursor + 1);
    } else {
      if (cursor <= 0) return false;
      setRead(cursor, false);
      moveCursor(cursor - 1);
    }
    ui.update();
    return true;
  }

  function jumpSentence(dir) {
    if (cursor < 0) return;
    if (dir > 0) {
      let j = cursor;
      while (j < tokens.length - 1 && !isSentenceEnd(j)) j++;
      j = Math.min(tokens.length - 1, j + 1);
      for (let k = cursor + 1; k <= j; k++) setRead(k, true);
      moveCursor(j);
    } else {
      // Start of the current sentence; if already there, the previous one.
      let j = cursor;
      if (j > 0 && isSentenceEnd(j - 1)) j--;
      while (j > 0 && !isSentenceEnd(j - 1)) j--;
      for (let k = cursor; k > j; k--) setRead(k, false);
      moveCursor(j);
    }
    ui.update();
  }

  // ---------- Hold-to-sweep ----------
  function press(dir) {
    hold.dir = dir;
    clearTimeout(hold.timer);
    cancelAnimationFrame(hold.raf);
    stepOnce(dir);
    armContinuous();
  }

  function armContinuous() {
    clearTimeout(hold.timer);
    cancelAnimationFrame(hold.raf);
    hold.timer = setTimeout(() => {
      hold.last = performance.now();
      hold.acc = 0;
      hold.raf = requestAnimationFrame(tick);
      ui.setSweeping(true);
    }, HOLD_DELAY);
  }

  function tick(now) {
    if (!hold.dir || !active) return;
    hold.acc += now - hold.last;
    hold.last = now;
    for (let guard = 0; guard < 30; guard++) {
      const need = (60000 / settings.wpm) * (hold.dir > 0 ? dwell(cursor) : 0.6);
      if (hold.acc < need) break;
      hold.acc -= need;
      if (!stepOnce(hold.dir)) {
        stopHold();
        return;
      }
    }
    hold.raf = requestAnimationFrame(tick);
  }

  function stopHold() {
    hold.dir = 0;
    hold.keys.clear();
    clearTimeout(hold.timer);
    cancelAnimationFrame(hold.raf);
    ui.setSweeping(false);
  }

  // ---------- Auto-scroll: keep the cursor in a comfortable band ----------
  function scrollParentOf(el) {
    let cached = scrollCache.get(el);
    if (cached) return cached;
    let cur = el;
    let found = null;
    while (cur && cur !== document.body && cur !== document.documentElement) {
      const oy = getComputedStyle(cur).overflowY;
      if ((oy === "auto" || oy === "scroll" || oy === "overlay") && cur.scrollHeight > cur.clientHeight + 4) {
        found = cur;
        break;
      }
      cur = cur.parentElement;
    }
    found = found || document.scrollingElement || document.documentElement;
    scrollCache.set(el, found);
    return found;
  }

  function followCursor(force = false) {
    if (cursor < 0) return;
    const r = rectOf(cursor);
    if (!r || (!r.width && !r.height)) return;
    const sc = scrollParentOf(tokens[cursor].sn.parentElement);
    const isRoot = sc === document.scrollingElement || sc === document.documentElement;
    let top = 0;
    let height = window.innerHeight;
    let left = 0;
    let width = window.innerWidth;
    if (!isRoot) {
      const cr = sc.getBoundingClientRect();
      top = Math.max(0, cr.top);
      height = Math.min(window.innerHeight, cr.bottom) - top;
      left = Math.max(0, cr.left);
      width = Math.min(window.innerWidth, cr.right) - left;
    }
    const topInset = host.topInset ? host.topInset() : 0;
    const relTop = r.top - top - topInset;
    const relBottom = r.bottom - top;
    const usable = height - topInset;
    let dy = 0;
    let dx = 0;
    if (force || relBottom > height * 0.78 || relTop < usable * 0.1) dy = relTop - usable * 0.3;
    if (r.right > left + width - 16 || r.left < left + 8) dx = r.left - left - width * 0.2;
    if (!dy && !dx) return;
    const far = Math.abs(dy) > height * 1.5;
    const reduce = window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches;
    const opts = { top: dy, left: dx, behavior: far || reduce ? "auto" : "smooth" };
    if (isRoot) window.scrollBy(opts);
    else sc.scrollBy(opts);
  }

  function cursorOnScreen() {
    const r = cursor >= 0 && rectOf(cursor);
    if (!r || (!r.width && !r.height)) return true;
    const topInset = host.topInset ? host.topInset() : 0;
    return r.top >= topInset && r.bottom <= window.innerHeight && r.left >= 0 && r.right <= window.innerWidth;
  }

  // First word that is actually on screen (where the eyes probably are).
  function firstVisibleIndex() {
    const n = tokens.length;
    if (!n) return -1;
    const topInset = host.topInset ? host.topInset() : 0;
    const vh = window.innerHeight;
    // Binary search on vertical position (tokens are roughly in visual order).
    let lo = 0;
    let hi = n - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const r = rectOf(mid);
      if (r && r.bottom > topInset) hi = mid;
      else lo = mid + 1;
    }
    for (let i = Math.max(0, lo - 40); i < Math.min(n, lo + 400); i++) {
      const r = rectOf(i);
      if (r && r.width > 0 && r.top >= topInset - 2 && r.bottom <= vh) return i;
    }
    return lo;
  }

  // Nearest token to a screen point (used when a click lands between words).
  function tokenNearPoint(x, y) {
    const start = firstVisibleIndex();
    if (start < 0) return -1;
    let best = -1;
    let bestD = Infinity;
    for (let i = Math.max(0, start - 50); i < tokens.length; i++) {
      const r = rectOf(i);
      if (!r) continue;
      if (r.top > window.innerHeight) break;
      const dx = x < r.left ? r.left - x : x > r.right ? x - r.right : 0;
      const dy = y < r.top ? r.top - y : y > r.bottom ? y - r.bottom : 0;
      const d = dx + dy * 3;
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    return bestD < 80 ? best : -1;
  }

  // ======================================================================
  // Session
  // ======================================================================
  function startSession() {
    if (!settings.enabled || !checkAlive()) return false;
    if (!ensureBuilt()) {
      ui.show("No readable text found here", "Alt+click a paragraph to read it", 3500);
      return false;
    }
    if (cursor < 0 && !restoreSaved()) moveCursor(firstVisibleIndex(), false);
    active = true;
    if (!cursorOnScreen()) followCursor(true); // bring a saved/paused spot back into view
    ui.show(null, hintText(), 0);
    ui.update();
    return true;
  }

  function pause(silent = false) {
    if (!active) return;
    active = false;
    stopHold();
    saveNow();
    if (silent) ui.hide();
    else ui.show("Paused", `${S.prettyKey(settings.keys.forward)} to resume`, 2500);
  }

  function resetAll() {
    stopHold();
    active = false;
    for (const t of tokens) {
      t.read = false;
      t.rRange = t.rKind = null;
    }
    if (readHL) readHL.clear();
    if (curHL) curHL.clear();
    cursor = -1;
    saved = null;
    clearTimeout(saveTimer);
    if (progressKey) chrome.storage.local.remove(progressKey).catch(() => {});
    ui.show("Progress cleared", "", 2000);
  }

  function hintText() {
    const f = S.prettyKey(settings.keys.forward);
    const b = S.prettyKey(settings.keys.backward);
    return `Hold ${f} to read · ${b} back · Shift+${f} sentence · Esc pause · Alt+click to jump`;
  }

  // ======================================================================
  // Input
  // ======================================================================
  function normKey(k) {
    return k && k.length === 1 ? k.toLowerCase() : k;
  }

  function isEditable(e) {
    const el = (e.composedPath && e.composedPath()[0]) || e.target;
    if (!el || el.nodeType !== 1) return false;
    if (el.isContentEditable) return true;
    const tag = el.tagName;
    if (tag === "TEXTAREA" || tag === "SELECT") return true;
    if (tag === "INPUT") {
      const type = (el.type || "text").toLowerCase();
      return !["checkbox", "radio", "button", "submit", "reset", "range", "color", "file", "image"].includes(type);
    }
    return !!el.closest('[role="textbox"],[role="combobox"],[role="searchbox"],[role="slider"],[role="spinbutton"]');
  }

  function onKeyDown(e) {
    if (!settings.enabled || !alive) return;
    if (e.isComposing || e.ctrlKey || e.metaKey || e.altKey || isEditable(e)) return;

    const key = normKey(e.key);
    const dir = key === normKey(settings.keys.forward) ? 1 : key === normKey(settings.keys.backward) ? -1 : 0;

    if (dir) {
      if (!active) return; // starting is handled by onKeyDownStart (bubble phase)
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.shiftKey) {
        jumpSentence(dir);
        return;
      }
      if (e.repeat) return; // the sweep loop handles held keys
      hold.keys.add(dir);
      press(dir);
      return;
    }

    if (!active) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopImmediatePropagation();
      pause();
    } else if (e.key === "=" || e.key === "+") {
      e.preventDefault();
      e.stopImmediatePropagation();
      changeWpm(WPM_STEP);
    } else if (e.key === "-" || e.key === "_") {
      e.preventDefault();
      e.stopImmediatePropagation();
      changeWpm(-WPM_STEP);
    }
  }

  // Starting a session runs after the page's own handlers (bubble phase on
  // window), so sites that use the arrow keys themselves (video players,
  // slideshows, maps) keep working: if the page already handled the key,
  // LexoScroll stays out of the way.
  function onKeyDownStart(e) {
    if (active || !settings.enabled || !alive) return;
    if (e.defaultPrevented || e.repeat || e.shiftKey || e.isComposing) return;
    if (e.ctrlKey || e.metaKey || e.altKey || isEditable(e)) return;
    if (normKey(e.key) !== normKey(settings.keys.forward)) return;
    if (!startSession()) return;
    e.preventDefault();
    // The press that starts a session only places the cursor; keep holding
    // and it starts sweeping.
    hold.keys.add(1);
    hold.dir = 1;
    armContinuous();
  }

  function onKeyUp(e) {
    const key = normKey(e.key);
    const dir = key === normKey(settings.keys.forward) ? 1 : key === normKey(settings.keys.backward) ? -1 : 0;
    if (!dir) return;
    hold.keys.delete(dir);
    if (hold.dir !== dir) return;
    if (hold.keys.size) {
      hold.dir = [...hold.keys][0];
    } else {
      stopHold();
    }
    if (active) e.preventDefault();
  }

  function changeWpm(delta) {
    settings.wpm = S.clampWpm(settings.wpm + delta);
    try {
      chrome.storage.local.set({ wpm: settings.wpm });
    } catch {
      checkAlive();
    }
    ui.update();
    ui.flash(`${settings.wpm} wpm`);
  }

  // Alt+click: put the cursor on the clicked word (and start reading).
  function onClick(e) {
    if (!e.altKey || e.button !== 0 || !settings.enabled || !alive) return;
    if (e.ctrlKey || e.metaKey || e.shiftKey) return;
    if (ui.contains(e.target)) return;
    e.preventDefault(); // Alt+click on a link would otherwise download it
    e.stopImmediatePropagation();
    placeAt(e.clientX, e.clientY);
  }

  function caretAt(x, y) {
    if (document.caretPositionFromPoint) {
      const p = document.caretPositionFromPoint(x, y);
      if (p) return { node: p.offsetNode, offset: p.offset };
    }
    if (document.caretRangeFromPoint) {
      const r = document.caretRangeFromPoint(x, y);
      if (r) return { node: r.startContainer, offset: r.startOffset };
    }
    return null;
  }

  function placeAt(x, y) {
    if (!checkAlive()) return;
    ensureBuilt();
    const caret = caretAt(x, y);
    let idx = -1;
    if (caret && caret.node.nodeType === 3) {
      idx = tokenAt(caret.node, caret.offset);
      if (idx < 0 && host.kind === "web" && /\S/.test(caret.node.data)) {
        // Text detection skipped this (a comment, a sidebar box...). Add the
        // section around it and track that too.
        for (const n of LexoDetect.around(caret.node)) extraNodes.add(n);
        extraNodes.add(caret.node);
        build(true);
        idx = tokenAt(caret.node, caret.offset);
      }
    }
    if (idx < 0) idx = tokenNearPoint(x, y);
    if (idx < 0) {
      ui.show("No readable text there", "", 2000);
      return;
    }
    moveCursor(idx, false);
    if (!active) {
      active = true;
      ui.show(null, hintText(), 0);
    }
    ui.update();
  }

  // ======================================================================
  // Saved progress
  // ======================================================================
  async function loadSaved() {
    if (!progressKey) return;
    try {
      const got = await chrome.storage.local.get(progressKey);
      saved = got[progressKey] || null;
    } catch {
      saved = null;
    }
  }

  // The cursor word plus the few words before it: enough to find the same
  // spot again even if the page gained or lost text since.
  function contextAt(i) {
    const out = [];
    for (let k = Math.max(0, i - 6); k <= i; k++) out.push(textOf(k));
    return out.join(" ");
  }

  // Apply saved progress if it still fits this page's text.
  function restoreSaved() {
    if (!saved || !tokens.length) return false;
    const { c, n, x, r } = saved;
    let at = -1;
    if (x) {
      // Search outward from the saved index for the same context.
      for (let d = 0; d < tokens.length && at < 0; d++) {
        for (const j of d ? [c + d, c - d] : [c]) {
          if (j >= 0 && j < tokens.length && contextAt(j) === x) {
            at = j;
            break;
          }
        }
      }
    } else if (Math.abs(tokens.length - n) <= n * 0.02) {
      at = c; // old save format: trust the index if the page is unchanged
    }
    if (at < 0) return false;
    const shift = at - c;
    for (const [a, b] of r || []) {
      for (let i = a + shift; i <= b + shift; i++) if (i >= 0 && i < tokens.length) setRead(i, true);
    }
    moveCursor(at, false);
    return true;
  }

  function scheduleSave() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveNow, 1200);
  }

  function saveNow() {
    clearTimeout(saveTimer);
    if (!progressKey || !built || cursor < 0 || !alive) return;
    const runs = [];
    let start = -1;
    for (let i = 0; i <= tokens.length; i++) {
      const read = i < tokens.length && tokens[i].read;
      if (read && start < 0) start = i;
      else if (!read && start >= 0) {
        runs.push([start, i - 1]);
        start = -1;
      }
    }
    saved = { c: cursor, n: tokens.length, x: contextAt(cursor), r: runs, t: Date.now() };
    try {
      chrome.storage.local.set({ [progressKey]: saved }).catch(() => {});
    } catch {
      checkAlive();
    }
  }

  // ======================================================================
  // Highlight styles
  // ======================================================================
  function applyStyle() {
    if (!styleEl) return;
    const [r, g, b] = S.COLORS[settings.color] || S.COLORS.amber;
    const c = (a) => `rgba(${r}, ${g}, ${b}, ${+a.toFixed(3)})`;
    const pdf = !!(host && host.pdfMode);
    // Current-word strength from the popup slider (10-100%). Dark pages get a
    // softer version so light text stays readable on top of it.
    // In the PDF reader the highlight is painted over the page image, so it
    // must stay see-through even at 100% or it would hide the word itself.
    const focus = S.clampFocus(settings.focus) / 100;
    let curAlpha = pdf ? 0.15 + focus * 0.5 : 0.15 + focus * 0.7;
    if (darkPage) curAlpha *= 0.65;
    const curBg = `background-color: ${c(curAlpha)};`;

    let read;
    if (settings.style === "dim") {
      // PDF glyphs are pixels on a canvas, so their colour can't change: wash
      // read words out with translucent white instead (same visual effect).
      if (pdf) read = "background-color: rgba(255, 255, 255, 0.62);";
      else read = `color: ${darkPage ? "rgba(255,255,255,0.38)" : "rgba(0,0,0,0.34)"};`;
    } else if (settings.style === "underline") {
      read = `text-decoration: underline 2px ${c(0.9)};`;
    } else {
      read = `background-color: ${c(pdf ? 0.22 : darkPage ? 0.2 : 0.3)};`;
    }
    const cur = settings.style === "dim" && !pdf ? `${curBg} color: inherit;` : curBg;
    styleEl.textContent = `::highlight(lexo-read){${read}}
::highlight(lexo-current){${cur}}`;
  }

  // ======================================================================
  // On-page status pill (shadow DOM so page CSS can't touch it)
  // ======================================================================
  const ui = (() => {
    let hostEl = null;
    let els = null;
    let hideTimer = 0;
    let hintTimer = 0;
    let flashTimer = 0;
    let message = null;

    function ensure() {
      if (hostEl && hostEl.isConnected) return;
      hostEl = document.createElement("lexoscroll-ui");
      hostEl.style.cssText = "all: initial; position: fixed; z-index: 2147483647; right: 18px; bottom: 18px;";
      const root = hostEl.attachShadow({ mode: "open" });
      root.innerHTML = `
        <style>
          :host { all: initial; }
          .pill {
            display: flex; align-items: center; gap: 10px;
            max-width: min(440px, calc(100vw - 36px));
            padding: 8px 8px 8px 14px;
            font: 500 12.5px/1.35 system-ui, -apple-system, "Segoe UI", sans-serif;
            color: #f4f1ea; background: rgba(24, 24, 27, 0.92);
            border: 1px solid rgba(255,255,255,0.08); border-radius: 14px;
            box-shadow: 0 8px 28px rgba(0,0,0,0.28), 0 1px 3px rgba(0,0,0,0.2);
            backdrop-filter: blur(8px);
            opacity: 0; transform: translateY(6px);
            transition: opacity .18s ease, transform .18s ease;
            pointer-events: auto; user-select: none; cursor: default;
          }
          .pill.show { opacity: 1; transform: none; }
          .pill.sweeping { opacity: 0.55; }
          .pill.sweeping:hover { opacity: 1; }
          .dot { flex: none; width: 8px; height: 8px; border-radius: 50%; background: #8a8a8e; }
          .dot.on { background: var(--lexo-accent, #ffc107); box-shadow: 0 0 0 3px rgba(255,193,7,0.18); }
          .text { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
          .main { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
          .main b { font-weight: 650; }
          .sub { color: #a8a6a0; font-size: 11.5px; font-weight: 450; }
          .sub:empty { display: none; }
          .bar { height: 3px; border-radius: 2px; background: rgba(255,255,255,0.1); overflow: hidden; margin-top: 3px; }
          .bar > i { display: block; height: 100%; width: 0; background: var(--lexo-accent, #ffc107); transition: width .2s ease; }
          .bar.hidden { display: none; }
          .x {
            flex: none; width: 24px; height: 24px; border: 0; border-radius: 8px; padding: 0;
            background: transparent; color: #a8a6a0; font: 16px/24px system-ui, sans-serif; cursor: pointer;
          }
          .x:hover { background: rgba(255,255,255,0.1); color: #fff; }
        </style>
        <div class="pill" role="status" aria-live="polite">
          <span class="dot"></span>
          <div class="text">
            <div class="main"></div>
            <div class="sub"></div>
            <div class="bar hidden"><i></i></div>
          </div>
          <button class="x" title="Hide (Esc pauses)" aria-label="Hide LexoScroll">×</button>
        </div>`;
      els = {
        pill: root.querySelector(".pill"),
        dot: root.querySelector(".dot"),
        main: root.querySelector(".main"),
        sub: root.querySelector(".sub"),
        bar: root.querySelector(".bar"),
        fill: root.querySelector(".bar > i"),
        x: root.querySelector(".x"),
      };
      els.x.addEventListener("click", (e) => {
        e.stopPropagation();
        if (active) pause(true);
        else hide();
      });
      els.pill.addEventListener("click", () => {
        if (active) {
          els.sub.textContent = els.sub.textContent ? "" : hintText();
        }
      });
      document.documentElement.appendChild(hostEl);
    }

    function accent() {
      const [r, g, b] = S.COLORS[settings.color] || S.COLORS.amber;
      hostEl.style.setProperty("--lexo-accent", `rgb(${r}, ${g}, ${b})`);
    }

    // message: headline (null = live reading status); sub: second line;
    // timeout: auto-hide after ms when not reading (0 = stay).
    function show(msg, sub, timeout) {
      ensure();
      accent();
      clearTimeout(hideTimer);
      clearTimeout(hintTimer);
      message = msg;
      els.sub.textContent = sub || "";
      render();
      requestAnimationFrame(() => els.pill.classList.add("show"));
      if (msg && timeout) {
        hideTimer = setTimeout(() => {
          message = null;
          if (active) render();
          else hide();
        }, timeout);
      }
      if (!msg && sub) hintTimer = setTimeout(() => (els.sub.textContent = ""), 6000);
    }

    function render() {
      if (!els) return;
      els.dot.classList.toggle("on", active);
      const showBar = cursor >= 0 && tokens.length > 0;
      els.bar.classList.toggle("hidden", !showBar);
      els.fill.style.width = `${percent()}%`;
      if (message) {
        els.main.textContent = message;
      } else if (active) {
        els.main.innerHTML = `<b>Reading</b> · ${percent()}% · ${settings.wpm} wpm`;
      } else {
        els.main.textContent = "LexoScroll";
      }
    }

    function update() {
      if (!els || !hostEl.isConnected) {
        if (active) show(null, "", 0);
        return;
      }
      render();
    }

    function flash(text) {
      if (!els) return;
      clearTimeout(flashTimer);
      message = text;
      render();
      flashTimer = setTimeout(() => {
        message = null;
        render();
      }, 900);
    }

    function setSweeping(on) {
      if (els) els.pill.classList.toggle("sweeping", on);
    }

    function hide() {
      clearTimeout(hideTimer);
      if (!els) return;
      els.pill.classList.remove("show");
    }

    function contains(node) {
      return !!hostEl && (node === hostEl || hostEl.contains(node));
    }

    return { show, update, flash, setSweeping, hide, contains };
  })();

  // ======================================================================
  // Popup messages
  // ======================================================================
  function status() {
    return {
      ok: true,
      kind: host ? host.kind : null,
      enabled: settings.enabled,
      supported,
      active,
      built,
      method,
      tokens: tokens.length,
      cursor,
      percent: percent(),
      hasProgress: cursor >= 0 || !!saved,
    };
  }

  function handleMessage(msg) {
    switch (msg && msg.type) {
      case "LEXO_STATUS":
        return status();
      case "LEXO_TOGGLE":
        if (active) pause();
        else startSession();
        return status();
      case "LEXO_RESET":
        resetAll();
        return status();
      default:
        return null;
    }
  }

  globalThis.LexoEngine = {
    init,
    handleMessage,
    refresh: () => {
      if (built) build(true);
    },
    restore: () => {
      if (cursor < 0 && settings.enabled) {
        ensureBuilt();
        if (restoreSaved()) {
          followCursor(true);
          ui.show(`You were ${percent()}% through`, `Press ${S.prettyKey(settings.keys.forward)} to continue`, 4500);
        }
      }
    },
    followCursor: () => followCursor(true),
    status,
    // For debugging from DevTools (content-script context): the tracked words.
    words: () => tokens.map((t, i) => (t.brk ? textOf(i) + " ¶" : textOf(i))),
  };
})();
