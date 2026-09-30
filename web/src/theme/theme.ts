import { useSyncExternalStore } from "react";

export const themes = ["dark", "light"] as const;
export type Theme = (typeof themes)[number];

const storageKey = "evoresearch.theme";
const listeners = new Set<() => void>();

function stored(): Theme {
  try {
    const value = localStorage.getItem(storageKey);
    return themes.includes(value as Theme) ? (value as Theme) : "dark";
  } catch {
    return "dark";
  }
}

let current: Theme = typeof document === "undefined" ? "dark" : stored();

/** Apply the saved theme before React renders to avoid a flash of the default. */
export function applyStoredTheme() {
  document.documentElement.dataset.theme = current;
}

export function setTheme(theme: Theme) {
  current = theme;
  document.documentElement.dataset.theme = theme;
  try {
    localStorage.setItem(storageKey, theme);
  } catch {
    // Private browsing may reject storage; the in-memory choice still applies.
  }
  for (const listener of listeners) listener();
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
