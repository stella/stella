import {
  detectPlatform,
  getHotkeyManager,
  matchesKeyboardEvent,
} from "@tanstack/react-hotkeys";
import type { HotkeyChord, IndividualKey } from "@tanstack/react-hotkeys";
import { panic } from "better-result";

import type { TranslationKey } from "@/i18n/types";

export const HOTKEYS = {
  TOGGLE_SIDEBAR: "Mod+B",
  SEARCH: "Mod+K",
  TOGGLE_CHAT: "Mod+J",
  NEW_CHAT: "Mod+Shift+J",
  NEW_MATTER: "Mod+Shift+E",
  LOG_TIME: "Mod+Alt+T",
  SELECT_ALL: "Mod+A",
  UNDO: "Mod+Z",
  REDO: "Mod+Shift+Z",
  FIND: "Mod+F",
  ACCEPT_SUGGESTION: "Alt+Enter",
  REJECT_SUGGESTION: "Alt+Shift+Enter",
  NEXT_SUGGESTION: "Alt+ArrowDown",
  PREVIOUS_SUGGESTION: "Alt+ArrowUp",
} as const satisfies Record<string, HotkeyChord>;

/**
 * System-wide shortcuts stella desktop registers, at their defaults
 * (`default_shortcut` in apps/desktop/src-tauri/src/clipboard_shortcut.rs).
 * The cheatsheet lists them; the browser never binds them.
 */
export const DESKTOP_HOTKEYS = {
  CLIPBOARD_HISTORY: "Mod+Shift+V",
} as const satisfies Record<string, HotkeyChord>;

/**
 * The cheatsheet dialog opens on `?`. `Shift+/` is intentionally NOT a
 * TanStack `HotkeyChord` (that type excludes `Shift+<punctuation>` because the
 * physical key that yields `?` is keyboard-layout dependent). We match the
 * produced character via `KeyboardEvent.key` instead, which is layout-correct.
 */
export const SHOW_SHORTCUTS_KEY = "?";

export const NAV_KEY: IndividualKey =
  detectPlatform() === "mac" ? "Control" : "Alt";

export const SHORTCUT_CONTEXTS = ["global", "workspace", "pdf"] as const;

export type ShortcutContext = (typeof SHORTCUT_CONTEXTS)[number];

/**
 * How a shortcut is bound. `hotkey` maps to a @tanstack `HotkeyChord` (bound with
 * `useHotkey`, displayed with `useFormatHotkey`); `char` is a bare produced
 * character (layout-correct, matched via `KeyboardEvent.key`); `desktop` is a
 * chord stella desktop registers system-wide: shown with the others, never
 * bound in the browser and not rebindable here (the desktop app owns it).
 */
export type ShortcutBinding =
  | { readonly type: "hotkey"; readonly hotkey: HotkeyChord }
  | { readonly type: "char"; readonly char: string }
  | { readonly type: "desktop"; readonly hotkey: HotkeyChord };

/**
 * The exact no-argument message keys used as shortcut and category labels.
 * Narrowing to this literal subset (rather than the full `TranslationKey`, which
 * includes keys that require ICU arguments) lets `t(key)` resolve to the
 * no-values overload, and keeps the registry's type-instantiation cost small.
 */
type ShortcutCategoryKey = Extract<
  TranslationKey,
  | "navigation.shortcutCategories.navigation"
  | "navigation.shortcutCategories.review"
  | "navigation.shortcutCategories.help"
  | "settings.account.security.desktopApp"
  | "common.actions"
>;

export type ShortcutLabelKey = Extract<
  TranslationKey,
  | "navigation.search"
  | "navigation.toggleSidebar"
  | "navigation.toggleChat"
  | "navigation.showShortcuts"
  | "navigation.openClipboardHistory"
  | "common.newMatter"
  | "common.logTime"
  | "common.find"
  | "common.accept"
  | "common.previous"
  | "common.next"
  | "chat.newChat"
  | "common.selectAll"
  | "docxReview.reject"
  | "legalReader.annotations.history.redoShortcut"
  | "legalReader.annotations.history.undoShortcut"
>;

type ShortcutDescriptorShape = {
  readonly id: string;
  readonly binding: ShortcutBinding;
  readonly labelKey: ShortcutLabelKey;
  readonly contexts: readonly ShortcutContext[];
  readonly capability?: "timeBilling";
};

type ShortcutGroupShape = {
  readonly categoryKey: ShortcutCategoryKey;
  readonly shortcuts: readonly ShortcutDescriptorShape[];
};

/**
 * Single source of truth for app-level keyboard shortcuts. The `?` cheatsheet
 * dialog (`KeyboardShortcutsDialog`), the press-echo HUD, and every real
 * `useHotkey` registration read their content from this registry (via the
 * per-user effective merge), so a shortcut cannot drift between what is shown
 * and what is bound. Adding a shortcut here is the only way to surface it;
 * there is no hand-maintained second list.
 */
export const SHORTCUT_GROUPS = [
  {
    categoryKey: "navigation.shortcutCategories.navigation",
    shortcuts: [
      {
        id: "search",
        binding: { type: "hotkey", hotkey: HOTKEYS.SEARCH },
        labelKey: "navigation.search",
        contexts: ["global"],
      },
      {
        id: "toggleSidebar",
        binding: { type: "hotkey", hotkey: HOTKEYS.TOGGLE_SIDEBAR },
        labelKey: "navigation.toggleSidebar",
        contexts: ["global"],
      },
      {
        id: "toggleChat",
        binding: { type: "hotkey", hotkey: HOTKEYS.TOGGLE_CHAT },
        labelKey: "navigation.toggleChat",
        contexts: ["global"],
      },
    ],
  },
  {
    categoryKey: "common.actions",
    shortcuts: [
      {
        id: "newMatter",
        binding: { type: "hotkey", hotkey: HOTKEYS.NEW_MATTER },
        labelKey: "common.newMatter",
        contexts: ["global", "workspace"],
      },
      {
        id: "logTime",
        binding: { type: "hotkey", hotkey: HOTKEYS.LOG_TIME },
        labelKey: "common.logTime",
        contexts: ["global"],
        capability: "timeBilling",
      },
      {
        id: "newChat",
        binding: { type: "hotkey", hotkey: HOTKEYS.NEW_CHAT },
        labelKey: "chat.newChat",
        contexts: ["global", "workspace"],
      },
      {
        id: "selectAll",
        binding: { type: "hotkey", hotkey: HOTKEYS.SELECT_ALL },
        labelKey: "common.selectAll",
        contexts: ["workspace"],
      },
      {
        id: "find",
        binding: { type: "hotkey", hotkey: HOTKEYS.FIND },
        labelKey: "common.find",
        contexts: ["workspace"],
      },
      // Undo is the same chord on every page that can show a reader (case
      // law, statutes, the inspector), so no other shortcut may take it.
      {
        id: "undoReaderAnnotation",
        binding: { type: "hotkey", hotkey: HOTKEYS.UNDO },
        labelKey: "legalReader.annotations.history.undoShortcut",
        contexts: ["global"],
      },
      {
        id: "redoReaderAnnotation",
        binding: { type: "hotkey", hotkey: HOTKEYS.REDO },
        labelKey: "legalReader.annotations.history.redoShortcut",
        contexts: ["global"],
      },
    ],
  },
  {
    categoryKey: "navigation.shortcutCategories.review",
    shortcuts: [
      {
        id: "acceptSuggestion",
        binding: { type: "hotkey", hotkey: HOTKEYS.ACCEPT_SUGGESTION },
        labelKey: "common.accept",
        contexts: ["pdf"],
      },
      {
        id: "rejectSuggestion",
        binding: { type: "hotkey", hotkey: HOTKEYS.REJECT_SUGGESTION },
        labelKey: "docxReview.reject",
        contexts: ["pdf"],
      },
      {
        id: "previousSuggestion",
        binding: { type: "hotkey", hotkey: HOTKEYS.PREVIOUS_SUGGESTION },
        labelKey: "common.previous",
        contexts: ["pdf"],
      },
      {
        id: "nextSuggestion",
        binding: { type: "hotkey", hotkey: HOTKEYS.NEXT_SUGGESTION },
        labelKey: "common.next",
        contexts: ["pdf"],
      },
    ],
  },
  {
    categoryKey: "settings.account.security.desktopApp",
    shortcuts: [
      {
        id: "desktopClipboardHistory",
        binding: {
          type: "desktop",
          hotkey: DESKTOP_HOTKEYS.CLIPBOARD_HISTORY,
        },
        labelKey: "navigation.openClipboardHistory",
        contexts: ["global"],
      },
    ],
  },
  {
    categoryKey: "navigation.shortcutCategories.help",
    shortcuts: [
      {
        id: "showShortcuts",
        binding: { type: "char", char: SHOW_SHORTCUTS_KEY },
        labelKey: "navigation.showShortcuts",
        contexts: ["global"],
      },
    ],
  },
] as const satisfies readonly ShortcutGroupShape[];

/** Stable identity derived from the only shortcut registry. */
export type ShortcutId =
  (typeof SHORTCUT_GROUPS)[number]["shortcuts"][number]["id"];

export type ShortcutDescriptor = Omit<ShortcutDescriptorShape, "id"> & {
  readonly id: ShortcutId;
};

export type ShortcutGroup = {
  readonly categoryKey: ShortcutCategoryKey;
  readonly shortcuts: readonly ShortcutDescriptor[];
};

export type ShortcutCapabilities = { readonly timeBilling: boolean };

/** The same capability projection is consumed by help, palettes, and binders. */
export const availableShortcutGroups = (
  groups: readonly ShortcutGroup[],
  capabilities: ShortcutCapabilities,
): ShortcutGroup[] =>
  groups.map((group) => ({
    ...group,
    shortcuts: group.shortcuts.filter(
      (shortcut) =>
        shortcut.capability === undefined || capabilities[shortcut.capability],
    ),
  }));

export type HotkeyPlatform = ReturnType<typeof detectPlatform>;

export const SSR_HOTKEY_PLATFORM: HotkeyPlatform = "linux";

export type HotkeyPlatformState =
  | { readonly status: "pre-mount"; readonly detected: HotkeyPlatform }
  | { readonly status: "mounted"; readonly detected: HotkeyPlatform };

/**
 * The server and first browser render always use one canonical platform.
 * Once mounted, labels can safely switch to the browser's detected platform.
 */
export const resolveHydrationSafeHotkeyPlatform = (
  state: HotkeyPlatformState,
): HotkeyPlatform =>
  state.status === "mounted" ? state.detected : SSR_HOTKEY_PLATFORM;

export type FormatHotkey = (hotkey: HotkeyChord) => string;

/**
 * Format a shortcut's full key combo for display. Callers pass the formatter
 * returned by useFormatHotkey().
 */
export const formatShortcutBinding = (
  binding: ShortcutBinding,
  formatHotkey: FormatHotkey,
): string => {
  switch (binding.type) {
    case "hotkey":
    case "desktop":
      return formatHotkey(binding.hotkey);
    case "char":
      return binding.char;
    default: {
      binding satisfies never;
      return panic(`Unhandled binding: ${String(binding)}`);
    }
  }
};

/**
 * Keeps a key press inside a text surface from reaching its ancestors' key
 * handlers, unless an active app hotkey claims it. The hotkeys skip a press
 * that a React handler has already stopped, so a surface that stopped every
 * press would silence search, the sidebar and the chat toggle while it has
 * focus.
 */
export const keepKeyPressLocal = (event: {
  readonly nativeEvent: KeyboardEvent;
  stopPropagation: () => void;
}): void => {
  const manager = getHotkeyManager();
  // Each registration matches the press the way its dispatch will, so a
  // non-Latin layout that reports Ctrl+K as Ctrl+л still reaches Mod+K.
  for (const registration of manager.registrations.state.values()) {
    if (
      registration.kind === "chord" &&
      matchesKeyboardEvent(
        event.nativeEvent,
        registration.hotkey,
        registration.options.platform,
      ) &&
      manager.hasActiveRegistration(registration.hotkey)
    ) {
      return;
    }
  }
  event.stopPropagation();
};

type TypingEvent = Pick<
  KeyboardEvent,
  "altKey" | "ctrlKey" | "getModifierState" | "key" | "metaKey"
>;

/**
 * Whether a key pressed on a button would write text in a field. Space is left
 * out: it presses the button. AltGr writes everywhere and may report as
 * Ctrl+Alt; Alt alone writes only on a Mac, where it is Option.
 */
export const writesText = (event: TypingEvent): boolean => {
  if (event.key === "Dead" || event.key === "Process") {
    return true;
  }
  if ([...event.key].length !== 1 || event.key === " " || event.metaKey) {
    return false;
  }
  return (
    event.getModifierState("AltGraph") ||
    (!event.ctrlKey && (!event.altKey || detectPlatform() === "mac"))
  );
};
