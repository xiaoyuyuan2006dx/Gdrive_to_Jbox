/**
 * Cross-surface 2×2 Appearance Manager (2 Skins × Dark/Light + Card-Art Background toggle).
 *
 * Skins (`jbox_theme_v1`):
 * - "obsidian": Default studio skin
 * - "kotomisu": Fujita Kotone (#f8c112/#fad356) × Hataya Misuzu (#7a99cf/#a0b6dc)
 *
 * Color Modes (`jbox_mode_v1`):
 * - "dark" (default)
 * - "light"
 *
 * Card-Art Background (`jbox_bg_v1`, used in kotomisu skin):
 * - "on" (default) | "off"
 */

export const THEME_STORAGE_KEY = "jbox_theme_v1";
export const MODE_STORAGE_KEY = "jbox_mode_v1";
export const CARD_BG_STORAGE_KEY = "jbox_bg_v1";

export const VALID_THEMES = new Set(["obsidian", "kotomisu"]);
export const VALID_MODES = new Set(["dark", "light"]);

export function normalizeTheme(raw) {
  return VALID_THEMES.has(raw) ? raw : "obsidian";
}

export function normalizeMode(raw) {
  return VALID_MODES.has(raw) ? raw : "dark";
}

export function normalizeCardBg(raw) {
  return raw === "off" || raw === false ? "off" : "on";
}

export function getNextTheme(current) {
  return normalizeTheme(current) === "kotomisu" ? "obsidian" : "kotomisu";
}

export function getNextMode(current) {
  return normalizeMode(current) === "light" ? "dark" : "light";
}

export function applyExtensionAppearance({ theme, mode, cardBg }, { animate = false } = {}) {
  const root = document.documentElement;
  if (animate) {
    root.classList.add("theme-transitioning");
    setTimeout(() => root.classList.remove("theme-transitioning"), 260);
  }
  const next = {
    theme: theme !== undefined ? normalizeTheme(theme) : normalizeTheme(root.getAttribute("data-theme")),
    mode: mode !== undefined ? normalizeMode(mode) : normalizeMode(root.getAttribute("data-mode")),
    cardBg:
      cardBg !== undefined
        ? normalizeCardBg(cardBg)
        : normalizeCardBg(root.getAttribute("data-card-bg")),
  };
  root.setAttribute("data-theme", next.theme);
  root.setAttribute("data-mode", next.mode);
  root.setAttribute("data-card-bg", next.cardBg);
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, next.theme);
    window.localStorage.setItem(MODE_STORAGE_KEY, next.mode);
    window.localStorage.setItem(CARD_BG_STORAGE_KEY, next.cardBg);
  } catch {
    // ignore storage errors
  }
  return next;
}

export async function loadAndSyncAppearance(onChange) {
  let state = {
    theme: "obsidian",
    mode: "dark",
    cardBg: "on",
  };
  try {
    const stored = await chrome.storage.local.get([
      THEME_STORAGE_KEY,
      MODE_STORAGE_KEY,
      CARD_BG_STORAGE_KEY,
    ]);
    state = applyExtensionAppearance({
      theme: stored?.[THEME_STORAGE_KEY],
      mode: stored?.[MODE_STORAGE_KEY],
      cardBg: stored?.[CARD_BG_STORAGE_KEY],
    });
  } catch {
    state = applyExtensionAppearance({});
  }
  if (typeof onChange === "function") onChange(state);

  if (chrome?.storage?.onChanged) {
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== "local") return;
      const hasChange =
        THEME_STORAGE_KEY in changes ||
        MODE_STORAGE_KEY in changes ||
        CARD_BG_STORAGE_KEY in changes;
      if (!hasChange) return;
      state = applyExtensionAppearance(
        {
          theme:
            THEME_STORAGE_KEY in changes ? changes[THEME_STORAGE_KEY].newValue : state.theme,
          mode: MODE_STORAGE_KEY in changes ? changes[MODE_STORAGE_KEY].newValue : state.mode,
          cardBg:
            CARD_BG_STORAGE_KEY in changes ? changes[CARD_BG_STORAGE_KEY].newValue : state.cardBg,
        },
        { animate: true }
      );
      if (typeof onChange === "function") onChange(state);
    });
  }
  return state;
}

export async function saveAppearance(partial, { animate = false } = {}) {
  const next = applyExtensionAppearance(partial, { animate });
  const payload = {};
  if (partial.theme !== undefined) payload[THEME_STORAGE_KEY] = next.theme;
  if (partial.mode !== undefined) payload[MODE_STORAGE_KEY] = next.mode;
  if (partial.cardBg !== undefined) payload[CARD_BG_STORAGE_KEY] = next.cardBg;
  try {
    if (Object.keys(payload).length > 0) {
      await chrome.storage.local.set(payload);
    }
  } catch {
    // ignore
  }
  return next;
}
