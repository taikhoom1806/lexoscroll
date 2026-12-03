const S = globalThis.LexoShared;
const $ = (id) => document.getElementById(id);

let settings = null;
let tab = null;
let listeningFor = null;

const READER_PREFIX = chrome.runtime.getURL("reader/reader.html");

init();

async function init() {
  settings = await S.getSettings();
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  renderSettings();
  bind();
  refreshStatus();
}

// ---------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------
function renderSettings() {
  $("enabled").checked = settings.enabled;
  document.body.classList.toggle("off", !settings.enabled);
  $("wpm").value = settings.wpm;
  $("wpmValue").textContent = `${settings.wpm} wpm`;
  $("pacing").checked = settings.pacing;
  $("focus").value = settings.focus;
  $("focusValue").textContent = `${settings.focus}%`;
  $("pdfOffer").checked = settings.pdfOffer;
  for (const b of $("style").children) b.classList.toggle("active", b.dataset.v === settings.style);
  for (const b of $("color").children) b.classList.toggle("active", b.dataset.v === settings.color);
  renderKeys();
  renderHelp();
}

function renderKeys() {
  for (const dir of ["forward", "backward"]) {
    const btn = $(`${dir}Key`);
    btn.classList.toggle("listening", listeningFor === dir);
    btn.innerHTML =
      listeningFor === dir
        ? "Press a key… (Esc cancels)"
        : `<span>${dir === "forward" ? "Forward" : "Back"}</span><kbd>${escapeHtml(S.prettyKey(settings.keys[dir]))}</kbd>`;
  }
}

function renderHelp() {
  const f = escapeHtml(S.prettyKey(settings.keys.forward));
  const b = escapeHtml(S.prettyKey(settings.keys.backward));
  $("helpList").innerHTML = [
    `Press <kbd>${f}</kbd> on an article to start at the first word on screen.`,
    `Hold <kbd>${f}</kbd> to sweep forward at your pace; tap it for one word.`,
    `Hold <kbd>${b}</kbd> to go back. Words you back over are un-marked.`,
    `<kbd>Shift</kbd>+<kbd>${f}</kbd> / <kbd>${b}</kbd> jumps a sentence.`,
    `<kbd>Alt</kbd>+click any word to move the cursor there.`,
    `<kbd>+</kbd> / <kbd>−</kbd> change the pace, <kbd>Esc</kbd> pauses.`,
    `Your place is saved per page and comes back when you return.`,
  ].map((s) => `<li>${s}</li>`).join("");
}

function save(patch) {
  Object.assign(settings, patch);
  chrome.storage.local.set(patch);
}

function bind() {
  $("enabled").addEventListener("change", (e) => {
    save({ enabled: e.target.checked });
    document.body.classList.toggle("off", !settings.enabled);
    refreshStatus();
  });
  $("wpm").addEventListener("input", (e) => {
    const wpm = S.clampWpm(e.target.value);
    $("wpmValue").textContent = `${wpm} wpm`;
    save({ wpm });
  });
  $("pacing").addEventListener("change", (e) => save({ pacing: e.target.checked }));
  $("focus").addEventListener("input", (e) => {
    const focus = S.clampFocus(e.target.value);
    $("focusValue").textContent = `${focus}%`;
    save({ focus });
  });
  $("pdfOffer").addEventListener("change", (e) => save({ pdfOffer: e.target.checked }));
  $("style").addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    save({ style: b.dataset.v });
    renderSettings();
  });
  $("color").addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    save({ color: b.dataset.v });
    renderSettings();
  });
  for (const dir of ["forward", "backward"]) {
    $(`${dir}Key`).addEventListener("click", () => {
      listeningFor = listeningFor === dir ? null : dir;
      renderKeys();
    });
  }
  document.addEventListener("keydown", onKeyCapture, true);
}

function onKeyCapture(e) {
  if (!listeningFor) return;
  e.preventDefault();
  e.stopPropagation();
  if (e.key === "Escape") {
    listeningFor = null;
    return renderKeys();
  }
  if (["Shift", "Control", "Alt", "Meta", "Tab", "Enter", "CapsLock"].includes(e.key)) return;
  const other = listeningFor === "forward" ? "backward" : "forward";
  const keys = { ...settings.keys, [listeningFor]: e.key };
  if (keys[other] === e.key) keys[other] = settings.keys[listeningFor]; // swap instead of duplicating
  listeningFor = null;
  save({ keys });
  renderKeys();
  renderHelp();
}

// ---------------------------------------------------------------------
// Status for the current tab
// ---------------------------------------------------------------------
async function send(msg) {
  if (!tab) return null;
  if (tab.url && tab.url.startsWith(READER_PREFIX)) {
    return chrome.runtime.sendMessage({ ...msg, target: tab.id }).catch(() => null);
  }
  return chrome.tabs.sendMessage(tab.id, msg).catch(() => null);
}

async function refreshStatus() {
  const url = (tab && tab.url) || "";
  if (!settings.enabled) {
    return setStatus({ title: "LexoScroll is off", sub: "Turn it on to track your reading." });
  }
  if (tab && !url) {
    return setStatus({
      title: "Can't run on this page",
      sub: "For local files, open chrome://extensions → LexoScroll → Details and turn on “Allow access to file URLs”.",
    });
  }
  if (!tab || isRestricted(url)) {
    return setStatus({ title: "Can't run on this page", sub: "Chrome doesn't allow extensions on its own pages or the Web Store." });
  }

  const res = await send({ type: "LEXO_STATUS" });

  if (!res) {
    if (/\.pdf($|[?#])/i.test(url)) return showNativePdf(url);
    return setStatus({
      title: "Reload to start",
      sub: "This tab was open before LexoScroll was installed or updated.",
      actions: [{ label: "Reload tab", primary: true, run: () => chrome.tabs.reload(tab.id).then(() => window.close()) }],
    });
  }

  if (res.kind === "pdf-native") return showNativePdf(url);

  if (!res.supported) {
    return setStatus({ title: "Not supported", sub: "This browser lacks the CSS Highlight API (Chrome 105+)." });
  }

  const f = S.prettyKey(settings.keys.forward);
  const actions = [];
  let status;

  if (res.active) {
    status = { title: `Reading · ${res.percent}%`, sub: `Hold ${f} on the page to keep going. Esc pauses.`, dot: "on" };
    actions.push({ label: "Pause", run: () => toggle() });
  } else if (res.cursor >= 0 || res.hasProgress) {
    status = { title: res.cursor >= 0 ? `${res.percent}% read` : "Saved place on this page", sub: `Press ${f} on the page to continue.`, dot: "ready" };
    actions.push({ label: "Continue", primary: true, run: () => toggle(true) });
  } else if (res.built && !res.tokens) {
    status = { title: "No readable text found", sub: "Alt+click a paragraph to read it anyway." };
  } else {
    status = { title: "Ready", sub: `Press ${f} on the page to start at the first word on screen.`, dot: "ready" };
    actions.push({ label: "Start reading", primary: true, run: () => toggle(true) });
  }
  if (res.cursor >= 0 || res.hasProgress) {
    actions.push({ label: "Clear progress", run: () => send({ type: "LEXO_RESET" }).then(refreshStatus) });
  }
  if (res.kind === "pdf-reader") {
    actions.push({ label: "Chrome viewer", run: () => chrome.tabs.update(tab.id, { url: res.fileUrl }).then(() => window.close()) });
  }
  status.actions = actions;
  status.progress = res.cursor >= 0 ? res.percent : null;
  setStatus(status);
}

function showNativePdf(url) {
  setStatus({
    title: "PDF in Chrome's viewer",
    sub: "Chrome doesn't let extensions highlight inside its PDF viewer. Open this PDF in the LexoScroll reader to track your place.",
    actions: [
      {
        label: "Open in LexoScroll reader",
        primary: true,
        run: () => chrome.runtime.sendMessage({ type: "LEXO_OPEN_READER", tabId: tab.id, url }).then(() => window.close()),
      },
    ],
  });
}

async function toggle(closeAfter) {
  await send({ type: "LEXO_TOGGLE" });
  if (closeAfter) window.close(); // hand keyboard focus back to the page
  else refreshStatus();
}

function setStatus({ title, sub = "", dot = "", actions = [], progress = null }) {
  $("statusTitle").textContent = title;
  $("statusSub").textContent = sub;
  $("statusDot").className = `dot ${dot}`;
  $("progress").hidden = progress === null;
  $("progressFill").style.width = `${progress || 0}%`;
  const box = $("actions");
  box.textContent = "";
  for (const a of actions) {
    const b = document.createElement("button");
    b.className = `btn${a.primary ? " primary" : ""}`;
    b.textContent = a.label;
    b.addEventListener("click", a.run);
    box.appendChild(b);
  }
}

function isRestricted(url) {
  return (
    !url ||
    /^(chrome|edge|about|devtools|view-source|chrome-untrusted):/i.test(url) ||
    /^https:\/\/(chrome\.google\.com\/webstore|chromewebstore\.google\.com)/i.test(url) ||
    (url.startsWith("chrome-extension:") && !url.startsWith(READER_PREFIX))
  );
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
}
