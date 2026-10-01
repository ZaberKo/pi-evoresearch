import { useSyncExternalStore } from "react";

export const themes = ["dark", "light"] as const;
export type Theme = (typeof themes)[number];

const storageKey = "evoresearch.theme";
const listeners = new Set<() => void>();

function stored(): Theme | null {
  try {
    const value = localStorage.getItem(storageKey);
    return themes.includes(value as Theme) ? (value as Theme) : null;
  } catch {
    return null;
  }
}

const systemTheme =
  typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia("(prefers-color-scheme: dark)")
    : null;
let preference = stored();
let current: Theme =
  preference ??
  (systemTheme ? (systemTheme.matches ? "dark" : "light") : "dark");

function apply(theme: Theme) {
  current = theme;
  document.documentElement.dataset.theme = theme;
  for (const listener of listeners) listener();
}

systemTheme?.addEventListener("change", (event) => {
  if (preference === null) apply(event.matches ? "dark" : "light");
});

/** Apply the saved or system theme before React renders to avoid a flash of the default. */
export function applyStoredTheme() {
  document.documentElement.dataset.theme = current;
}

export function setTheme(theme: Theme) {
  preference = theme;
  apply(theme);
  try {
    localStorage.setItem(storageKey, theme);
  } catch {
    // Private browsing may reject storage; the in-memory choice still applies.
  }
}

export function useTheme(): [Theme, (theme: Theme) => void] {
  const theme = useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => current,
    () => "dark" as Theme,
  );
  return [theme, setTheme];
}
