// Minimal UI localization helper. Dictionaries live in /viewer/locales/*.json.
let currentLocale = "en";
let dict = {};
let fallback = {};

const cache = new Map();

export function resolveLocale(setting, systemLocale = navigator.language) {
  if (setting === "en" || setting === "ko") return setting;
  return String(systemLocale || "").toLowerCase().startsWith("ko") ? "ko" : "en";
}

async function fetchDict(locale) {
  if (cache.has(locale)) return cache.get(locale);
  const res = await fetch(`/viewer/locales/${locale}.json`);
  if (!res.ok) return {};
  const data = await res.json();
  cache.set(locale, data);
  return data;
}

export async function initI18n(setting, systemLocale) {
  const next = resolveLocale(setting, systemLocale);
  fallback = await fetchDict("en");
  dict = next === "en" ? fallback : await fetchDict(next);
  currentLocale = next;
  document.documentElement.lang = next;
  return next;
}

export function getLocale() {
  return currentLocale;
}

export function t(key, vars) {
  let out = dict[key] ?? fallback[key] ?? key;
  if (vars) {
    for (const [k, v] of Object.entries(vars)) out = out.replaceAll(`{${k}}`, String(v));
  }
  return out;
}

export function applyI18n(root = document) {
  for (const el of root.querySelectorAll("[data-i18n]")) {
    el.textContent = t(el.dataset.i18n);
  }
  for (const el of root.querySelectorAll("[data-i18n-html]")) {
    el.innerHTML = t(el.dataset.i18nHtml);
  }
  for (const el of root.querySelectorAll("[data-i18n-title]")) {
    el.title = t(el.dataset.i18nTitle);
  }
  for (const el of root.querySelectorAll("[data-i18n-aria-label]")) {
    el.setAttribute("aria-label", t(el.dataset.i18nAriaLabel));
  }
  for (const el of root.querySelectorAll("[data-i18n-placeholder]")) {
    el.placeholder = t(el.dataset.i18nPlaceholder);
  }
  for (const el of root.querySelectorAll("[data-i18n-prompt]")) {
    el.dataset.prompt = t(el.dataset.i18nPrompt);
  }
}
