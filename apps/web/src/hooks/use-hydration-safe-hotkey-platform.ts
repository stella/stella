import { useSyncExternalStore } from "react";

import { detectPlatform, useFormatForDisplay } from "@tanstack/react-hotkeys";
import type { HotkeyChord } from "@tanstack/react-hotkeys";

import { resolveHydrationSafeHotkeyPlatform } from "@/lib/hotkeys";
import type { FormatHotkey, HotkeyPlatform } from "@/lib/hotkeys";

const subscribeToPlatform = (_onStoreChange: () => void) => () => undefined;

const getServerPlatform = (): HotkeyPlatform =>
  resolveHydrationSafeHotkeyPlatform({
    status: "pre-mount",
    detected: detectPlatform(),
  });

const getBrowserPlatform = (): HotkeyPlatform =>
  resolveHydrationSafeHotkeyPlatform({
    status: "mounted",
    detected: detectPlatform(),
  });

/**
 * Returns the canonical SSR platform through hydration, then the browser's
 * actual platform after mount.
 */
export const useHydrationSafeHotkeyPlatform = (): HotkeyPlatform =>
  useSyncExternalStore(
    subscribeToPlatform,
    getBrowserPlatform,
    getServerPlatform,
  );

/**
 * Formats hotkeys as labels with the hydration-safe platform and, once loaded
 * in Chromium browsers, the user's keyboard layout. Use this for every
 * shortcut rendered as text.
 */
export const useFormatHotkey = (): FormatHotkey => {
  const platform = useHydrationSafeHotkeyPlatform();
  const formatForDisplay = useFormatForDisplay();
  return (hotkey: HotkeyChord) => formatForDisplay(hotkey, { platform });
};
