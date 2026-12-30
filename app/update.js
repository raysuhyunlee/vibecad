// The update window: shows the new version's What's New notes, then download and install progress.
const api = window.vibecadUpdate;
const notes = document.getElementById("notes");
const progress = document.getElementById("progress");
const error = document.getElementById("error");
const later = document.getElementById("later");
const install = document.getElementById("install");

// Only plain text structure survives from the release notes; links must be web links.
const KEEP = new Set(["P", "UL", "OL", "LI", "A", "CODE", "STRONG", "EM", "B", "I", "BR", "H4", "H5", "H6"]);
function clean(node) {
  if (node.nodeType === Node.TEXT_NODE) return document.createTextNode(node.textContent);
  if (node.nodeType !== Node.ELEMENT_NODE) return document.createDocumentFragment();
  const out = KEEP.has(node.tagName) ? document.createElement(node.tagName) : document.createDocumentFragment();
  if (node.tagName === "A") {
    const href = node.getAttribute("href") ?? "";
    if (/^https?:\/\//i.test(href)) out.href = href;
  }
  for (const child of node.childNodes) out.append(clean(child));
  return out;
}

/** The section under a "What's New" (or GitHub's "What's Changed") heading, up to the next heading of its level. */
function whatsNew(html) {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const head = [...doc.body.querySelectorAll("h1, h2, h3")].find((h) => /what\W*s\s+(new|changed)/i.test(h.textContent));
  if (!head) return null;
  const level = Number(head.tagName[1]);
  const out = document.createDocumentFragment();
  for (let n = head.nextSibling; n; n = n.nextSibling) {
    if (/^H[1-6]$/.test(n.nodeName) && Number(n.nodeName[1]) <= level) break;
    out.append(clean(n));
  }
  return out.textContent.trim() ? out : null;
}

/** Minimal safe markdown renderer for localized release-notes.json entries. */
function appendInline(el, text) {
  const re = /`([^`]+)`|\*\*([^*]+)\*\*|\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g;
  let last = 0, m;
  while ((m = re.exec(text))) {
    if (m.index > last) el.append(document.createTextNode(text.slice(last, m.index)));
    if (m[1] != null) {
      const code = document.createElement("code");
      code.textContent = m[1];
      el.append(code);
    } else if (m[2] != null) {
      const strong = document.createElement("strong");
      strong.textContent = m[2];
      el.append(strong);
    } else {
      const a = document.createElement("a");
      a.href = m[4];
      a.textContent = m[3];
      el.append(a);
    }
    last = re.lastIndex;
  }
  if (last < text.length) el.append(document.createTextNode(text.slice(last)));
}
function renderMarkdown(md) {
  const out = document.createDocumentFragment();
  let list = null;
  for (const raw of String(md).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) { list = null; continue; }
    if (/^#{1,6}\s+/.test(line)) { list = null; continue; }
    const bullet = line.match(/^[-*]\s+(.*)$/);
    if (bullet) {
      if (!list) { list = document.createElement("ul"); out.append(list); }
      const li = document.createElement("li");
      appendInline(li, bullet[1]);
      list.append(li);
    } else {
      list = null;
      const p = document.createElement("p");
      appendInline(p, line);
      out.append(p);
    }
  }
  return out.textContent.trim() ? out : null;
}

let strings = {};
function ut(key, fallback, vars) {
  let out = strings[key] ?? fallback;
  if (vars) for (const [k, v] of Object.entries(vars)) out = out.replaceAll(`{${k}}`, String(v));
  return out;
}

// The window fits its content, up to the main process's limit, past which the notes scroll.
function fit() {
  const fixed = document.querySelector("header").offsetHeight + document.querySelector("footer").offsetHeight;
  // Measure the notes at their own height, not stretched to the current window.
  notes.style.flex = "none";
  const content = notes.hidden ? 0 : notes.scrollHeight;
  notes.style.flex = "";
  api.resize(Math.ceil(fixed + content));
}

function setState({ phase, percent, message }) {
  const busy = phase === "downloading" || phase === "installing";
  progress.hidden = !busy;
  error.hidden = phase !== "error";
  if (phase === "error") error.textContent = message;
  const value = phase === "installing" ? 100 : Math.round(percent ?? 0);
  progress.firstElementChild.style.width = `${value}%`;
  progress.setAttribute("aria-valuenow", String(value));
  install.disabled = busy;
  install.textContent = phase === "downloading"
    ? ut("update.downloading", `Downloading... ${value}%`, { percent: value })
    : phase === "installing"
      ? ut("update.installing", "Installing...")
      : ut("update.install", "Install and Restart");
  later.textContent = busy ? ut("common.cancel", "Cancel") : ut("update.later", "Later");
  later.disabled = phase === "installing";
}

install.addEventListener("click", () => api.install());
later.addEventListener("click", () => api.later());
addEventListener("keydown", (e) => { if (e.key === "Escape" && !later.disabled) api.later(); });
api.onState(setState);

(async () => {
  const info = await api.info();
  strings = info.strings ?? {};
  const locale = info.locale ?? "en";
  document.documentElement.lang = locale;
  document.title = ut("update.windowTitle", "Vibecad Update");
  document.querySelector("header h1").textContent = ut("update.heading", "New version is out!");
  notes.setAttribute("aria-label", ut("aria.whatsNew", "What's New"));
  progress.setAttribute("aria-label", ut("aria.updateProgress", "Update progress"));
  later.textContent = ut("update.later", "Later");
  install.textContent = ut("update.install", "Install and Restart");
  document.getElementById("version").textContent = `Vibecad ${info.version}`;
  const section = info.localizedNotes ? renderMarkdown(info.localizedNotes) : (info.notes ? whatsNew(info.notes) : null);
  if (section) {
    notes.append(section);
    notes.hidden = false;
  }
  fit();
})();
