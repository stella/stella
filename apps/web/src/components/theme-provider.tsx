import { createContext, use, useSyncExternalStore } from "react";
import type { PropsWithChildren } from "react";

import { useLayoutSyncEffect } from "@stll/ui/effects";

import { useHydrated } from "@/hooks/use-hydrated";
import { THEMES } from "@/lib/account/presentation-prefs/preferences";
import type { PresentationPrefs } from "@/lib/account/presentation-prefs/preferences";
import { usePresentationPrefs } from "@/lib/account/presentation-prefs/provider";
import { forceReflow } from "@/lib/utils";

import { syncThemeColorMeta } from "./theme-color";

type Theme = PresentationPrefs["theme"];

type ThemeProviderState = {
  theme: Theme;
  setTheme: (theme: Theme) => void;
  resolvedTheme: "light" | "dark";
};

const initialState: ThemeProviderState = {
  theme: "system",
  setTheme: () => undefined,
  resolvedTheme: "light",
};

const ThemeProviderContext = createContext(initialState);

const getSystemTheme = (): "light" | "dark" => {
  if (typeof matchMedia === "undefined") {
    return "light";
  }

  if (matchMedia("(prefers-color-scheme: dark)").matches) {
    return "dark";
  }

  return "light";
};

const subscribeToSystemTheme = (onStoreChange: () => void) => {
  const mediaQuery = matchMedia("(prefers-color-scheme: dark)");
  mediaQuery.addEventListener("change", onStoreChange);
  return () => mediaQuery.removeEventListener("change", onStoreChange);
};

const useSystemTheme = (): "light" | "dark" =>
  useSyncExternalStore(subscribeToSystemTheme, getSystemTheme, () => "light");

const suppressTransitions = () => {
  const style = document.createElement("style");
  style.textContent = "*, *::before, *::after { transition: none !important; }";
  document.head.append(style);
  // Force reflow so suppression takes effect before class changes
  forceReflow(document.documentElement);
  return () => {
    // Commit the themed values while transitions are still suppressed. A
    // requestAnimationFrame callback runs before paint, so removing the style
    // without this second flush can animate the theme change after all.
    forceReflow(document.documentElement);
    requestAnimationFrame(() => style.remove());
  };
};

export const ThemeProvider = ({ children }: PropsWithChildren) => {
  const hydrated = useHydrated();
  const {
    prefs: { theme },
    setPrefs,
  } = usePresentationPrefs();
  const systemTheme = useSystemTheme();
  const resolvedTheme = theme === "system" ? systemTheme : theme;

  const setTheme = (next: Theme) => {
    setPrefs(() => ({ theme: next }));
  };

  useLayoutSyncEffect(() => {
    if (!hydrated) {
      return;
    }
    const root = document.documentElement;
    const restore = suppressTransitions();
    root.classList.toggle("dark", resolvedTheme === "dark");
    // Keep native controls in sync when an explicit theme replaces system mode.
    root.style.setProperty("color-scheme", resolvedTheme);
    // prepaint-init.js paints the root near-black until the stylesheet
    // arrives. Left in place it outlives a switch to light, and browsers
    // that tint their chrome from the root (iOS Safari's status bar) stay
    // black; without it the body's themed background reaches the canvas.
    root.style.removeProperty("background-color");
    syncThemeColorMeta();
    restore();
  }, [hydrated, resolvedTheme]);

  return (
    <ThemeProviderContext value={{ theme, setTheme, resolvedTheme }}>
      {children}
    </ThemeProviderContext>
  );
};

export const useTheme = (): ThemeProviderState => use(ThemeProviderContext);

export { THEMES };
