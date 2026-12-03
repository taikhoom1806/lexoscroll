// LexoScroll reading-text detection for normal web pages.
//
// Goal: return the live DOM text nodes that make up the thing a person is
// actually reading (article body, paper, post), in reading order, and leave
// out navigation, menus, sidebars, ads, share bars, comment widgets and so on.
//
// Primary detector: Mozilla's Readability (lib/Readability.js), the same
// algorithm behind Firefox Reader View. Readability works on a *copy* of the
// page and returns new markup, so to map its result back onto the live page
// every element in the copy is tagged with its index in the live page first.
// Readability keeps element attributes when it moves or retags elements, so
// each kept text node can be traced back to the live element that holds it,
// even if Readability rebuilt parts of the tree.
//
// Fallback (pages that are not articles: docs sites, forums, search results,
// plain-text files): a heuristic walk that keeps visible text blocks and drops
// link-heavy or obviously decorative ones.

(() => {
  if (globalThis.LexoDetect) return;

  const ID_ATTR = "data-lexo-i";

  const SKIP_TAGS = new Set([
    "SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "TEXTAREA", "INPUT", "SELECT",
    "OPTION", "BUTTON", "CANVAS", "IFRAME", "OBJECT", "EMBED", "VIDEO", "AUDIO",
  ]);

  // Never tracked, whichever detector found the text.
  const HARD_EXCLUDE = [
    "button", "select", "textarea", "lexoscroll-ui",
    "[hidden]", '[aria-hidden="true"]',
    '[contenteditable=""]', '[contenteditable="true"]',
    '[role="button"]', '[role="menu"]', '[role="menubar"]', '[role="toolbar"]', '[role="tablist"]',
    ".sr-only", ".visually-hidden", ".screen-reader-text",
    ".mjx-assistive-mml", ".katex-mathml",
  ].join(",");

  // Page chrome. Readability already strips this; the fallback must do it itself.
  const SOFT_EXCLUDE = [
    "nav", "footer", "aside", "form", "menu", "header:not(article header)",
    '[role="navigation"]', '[role="banner"]', '[role="contentinfo"]',
    '[role="complementary"]', '[role="search"]', '[role="dialog"]',
  ].join(",");

  const NOISE_RE =
    /(^|[\s_-])(nav|navbar|menu|footer|sidebar|comments?|advert|ads?|sponsor|banner|promo|newsletter|cookie|consent|social|share|sharing|related|recommend|breadcrumbs?|popup|modal|subscribe|signup|toolbar)($|[\s_-])/i;

  const BLOCK_TAGS = new Set([
    "P", "DIV", "LI", "UL", "OL", "DL", "DT", "DD", "H1", "H2", "H3", "H4", "H5", "H6",
    "BLOCKQUOTE", "PRE", "TABLE", "TBODY", "THEAD", "TR", "TD", "TH", "CAPTION",
    "SECTION", "ARTICLE", "MAIN", "HEADER", "FOOTER", "ASIDE", "NAV", "FIGURE",
    "FIGCAPTION", "DETAILS", "SUMMARY", "ADDRESS", "FORM", "FIELDSET", "BODY",
  ]);

  function blockOf(el) {
    while (el && !BLOCK_TAGS.has(el.tagName)) el = el.parentElement;
    return el;
  }

  function hasText(node) {
    return /\S/.test(node.data);
  }

  function textLength(nodes) {
    let n = 0;
    for (const t of nodes) n += t.data.trim().length;
    return n;
  }

  // ---------- Readability ----------
  function viaReadability(doc) {
    if (typeof Readability !== "function" || !doc.body) return null;

    const liveEls = doc.getElementsByTagName("*");
    const clone = doc.cloneNode(true);
    const cloneEls = clone.getElementsByTagName("*");
    if (cloneEls.length !== liveEls.length) return null;

    const live = new Array(liveEls.length);
    for (let i = 0; i < liveEls.length; i++) {
      live[i] = liveEls[i];
      cloneEls[i].setAttribute(ID_ATTR, i);
    }

    let article;
    try {
      article = new Readability(clone, {
        keepClasses: true,
        charThreshold: 300,
        serializer: (el) => el, // hand back the element itself, not its HTML
      }).parse();
    } catch (err) {
      console.debug("[LexoScroll] Readability failed:", err);
      return null;
    }
    if (!article || !article.content || !article.content.nodeType) return null;

    // Live elements whose direct text children belong to the article.
    const keep = new Set();
    const walker = clone.createTreeWalker(article.content, NodeFilter.SHOW_TEXT);
    let t;
    while ((t = walker.nextNode())) {
      if (!hasText(t)) continue;
      let el = t.parentElement;
      while (el && !el.hasAttribute(ID_ATTR)) el = el.parentElement;
      if (el) {
        const liveEl = live[+el.getAttribute(ID_ATTR)];
        if (liveEl) keep.add(liveEl);
      }
    }
    if (!keep.size) return null;

    const nodes = [];
    const liveWalker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
    while ((t = liveWalker.nextNode())) {
      if (keep.has(t.parentElement) && hasText(t) && !excludedHard(t.parentElement)) nodes.push(t);
    }
    return nodes;
  }

  // ---------- Heuristic fallback ----------
  const hardCache = new WeakMap();
  function excludedHard(el) {
    let v = hardCache.get(el);
    if (v === undefined) {
      v = !!el.closest(HARD_EXCLUDE);
      hardCache.set(el, v);
    }
    return v;
  }

  // soft = true also drops page chrome (nav, footers, sidebars, link lists).
  function viaHeuristic(root, soft = true) {
    if (!root) return [];
    const nodes = [];
    const elCache = new Map();
    const blockCache = new Map();

    const blockStats = (block) => {
      let s = blockCache.get(block);
      if (s) return s;
      const text = block.textContent || "";
      const len = text.replace(/\s+/g, " ").trim().length;
      let linkLen = 0;
      for (const a of block.querySelectorAll("a")) linkLen += (a.textContent || "").trim().length;
      let noise = false;
      for (let el = block; el && el !== root.parentElement; el = el.parentElement) {
        const cls = typeof el.className === "string" ? el.className : "";
        if (NOISE_RE.test(cls) || NOISE_RE.test(el.id || "")) {
          noise = true;
          break;
        }
      }
      s = { len, linkDensity: len ? linkLen / len : 0, noise };
      blockCache.set(block, s);
      return s;
    };

    const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let t;
    while ((t = walker.nextNode())) {
      if (!hasText(t)) continue;
      const el = t.parentElement;
      if (!el || SKIP_TAGS.has(el.tagName)) continue;

      let ok = elCache.get(el);
      if (ok === undefined) {
        ok = !excludedHard(el) && !(soft && el.closest(SOFT_EXCLUDE));
        if (ok && soft) {
          const block = blockOf(el) || root;
          const s = blockStats(block);
          if (s.noise && s.len < 400) ok = false;
          else if (s.linkDensity > 0.5) ok = false;
          else if (s.len < 20 && !/^(P|LI|H[1-6]|BLOCKQUOTE|PRE|TD|DD|FIGCAPTION|BODY)$/.test(block.tagName)) ok = false;
        }
        elCache.set(el, ok);
      }
      if (ok) nodes.push(t);
    }
    return nodes;
  }

  // ---------- Public API ----------
  // Main detection: { nodes: Text[], method: "article" | "page" }
  function findReadable(doc = document) {
    let nodes = null;
    let method = "article";
    const t0 = performance.now();
    try {
      nodes = viaReadability(doc);
    } catch (err) {
      console.debug("[LexoScroll] article detection error:", err);
    }
    if (!nodes || textLength(nodes) < 250) {
      method = "page";
      nodes = viaHeuristic(doc.body, true);
      if (textLength(nodes) < 40) nodes = viaHeuristic(doc.body, false);
    }
    console.debug(`[LexoScroll] detected ${nodes.length} text nodes via ${method} in ${Math.round(performance.now() - t0)}ms`);
    return { nodes, method };
  }

  // When the reader Alt+clicks text that detection left out (a comment, a
  // sidebar box, a caption): the readable text of the section around it.
  function around(node) {
    const doc = node.ownerDocument;
    let el = node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
    let root = null;
    for (let cur = el; cur && cur !== doc.body; cur = cur.parentElement) {
      if ((cur.textContent || "").length > 600) {
        root = cur;
        break;
      }
    }
    return viaHeuristic(root || doc.body, false);
  }

  globalThis.LexoDetect = { findReadable, around, blockOf, BLOCK_TAGS, HARD_EXCLUDE };
})();
