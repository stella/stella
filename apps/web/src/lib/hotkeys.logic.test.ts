import { formatForDisplay } from "@tanstack/react-hotkeys";
import type { HotkeyChord } from "@tanstack/react-hotkeys";
import { describe, expect, test } from "bun:test";

import {
  availableShortcutGroups,
  DESKTOP_HOTKEYS,
  formatShortcutBinding,
  HOTKEYS,
  resolveHydrationSafeHotkeyPlatform,
  SHORTCUT_CONTEXTS,
  SHORTCUT_GROUPS,
  SSR_HOTKEY_PLATFORM,
  writesText,
} from "@/lib/hotkeys";
import type { HotkeyPlatform } from "@/lib/hotkeys";
import {
  collectShortcutCandidates,
  findContextCollisions,
  isRebindableShortcut,
  parseUserShortcuts,
} from "@/lib/shortcut-overrides";

const HOTKEY_PLATFORM_BY_NAME = {
  mac: "mac",
  windows: "windows",
  linux: "linux",
} as const satisfies Record<HotkeyPlatform, HotkeyPlatform>;

const HOTKEY_PLATFORMS = Object.values(HOTKEY_PLATFORM_BY_NAME);

// Outside a component the formatter takes the platform explicitly, as
// useFormatHotkey() passes the hydration-safe one.
const formatHotkeyForPlatform = (
  hotkey: HotkeyChord,
  platform: HotkeyPlatform,
): string =>
  // oxlint-disable-next-line typescript/no-deprecated -- Outside a component; @tanstack/react-hotkeys documents calling formatForDisplay directly with an explicit platform.
  formatForDisplay(hotkey, { platform });

const allShortcuts = SHORTCUT_GROUPS.flatMap((group) =>
  group.shortcuts.map((shortcut) => ({
    categoryKey: group.categoryKey,
    ...shortcut,
  })),
);

describe("shortcut registry is the single source of truth", () => {
  test("capability gates project the same registry for help and binding", () => {
    for (const timeBilling of [false, true]) {
      const projected = availableShortcutGroups(SHORTCUT_GROUPS, {
        timeBilling,
      });
      const helpIds = projected.flatMap((group) =>
        group.shortcuts.map((shortcut) => shortcut.id),
      );
      const bindingIds = projected.flatMap((group) =>
        group.shortcuts
          .filter((shortcut) => shortcut.binding.type === "hotkey")
          .map((shortcut) => shortcut.id),
      );
      expect(helpIds.includes("logTime")).toBe(timeBilling);
      expect(bindingIds.includes("logTime")).toBe(timeBilling);
      for (const shortcut of allShortcuts) {
        const available = !("capability" in shortcut) || timeBilling;
        expect(helpIds.includes(shortcut.id)).toBe(available);
        if (shortcut.binding.type === "hotkey") {
          expect(bindingIds.includes(shortcut.id)).toBe(available);
        }
      }
    }
  });
  // Kills the drift bug class: the cheatsheet renders the full registry, so a
  // shortcut cannot exist without a unique, labelled row.
  test("every registry shortcut renders in the cheatsheet with a unique row", () => {
    const rows = allShortcuts.map(
      (shortcut) => `${shortcut.categoryKey}::${shortcut.labelKey}`,
    );
    expect(new Set(rows).size).toBe(rows.length);

    for (const shortcut of allShortcuts) {
      for (const platform of HOTKEY_PLATFORMS) {
        expect(
          formatShortcutBinding(shortcut.binding, (hotkey) =>
            formatHotkeyForPlatform(hotkey, platform),
          ).length,
        ).toBeGreaterThan(0);
      }
    }
  });

  test("every registry shortcut has a unique, stable id", () => {
    const ids = allShortcuts.map((shortcut) => shortcut.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe("stella desktop's shortcuts", () => {
  const desktopShortcuts = allShortcuts.filter(
    (shortcut) => shortcut.binding.type === "desktop",
  );

  test("the clipboard history shortcut is listed under stella desktop", () => {
    expect(
      desktopShortcuts.map((shortcut) => [
        shortcut.categoryKey,
        shortcut.id,
        shortcut.binding,
      ]),
    ).toEqual([
      [
        "settings.account.security.desktopApp",
        "desktopClipboardHistory",
        { type: "desktop", hotkey: DESKTOP_HOTKEYS.CLIPBOARD_HISTORY },
      ],
    ]);
  });

  test("they read per platform and are never rebindable here", () => {
    for (const shortcut of desktopShortcuts) {
      expect(isRebindableShortcut(shortcut.id)).toBe(false);
      // A stored override for one is dropped on read, as for any fixed key:
      // the same well-formed value is kept for a rebindable shortcut.
      expect(
        parseUserShortcuts(JSON.stringify({ [shortcut.id]: "Mod+M" })),
      ).toEqual({});
      expect(parseUserShortcuts(JSON.stringify({ search: "Mod+M" }))).toEqual({
        search: { type: "hotkey", hotkey: "Mod+M" },
      });
    }
    const clipboard = desktopShortcuts[0];
    expect(clipboard).toBeDefined();
    if (clipboard) {
      expect(
        formatShortcutBinding(clipboard.binding, (hotkey) =>
          formatHotkeyForPlatform(hotkey, "mac"),
        ),
      ).toBe(formatHotkeyForPlatform("Mod+Shift+V", "mac"));
      expect(
        formatShortcutBinding(clipboard.binding, (hotkey) =>
          formatHotkeyForPlatform(hotkey, "windows"),
        ),
      ).toBe(formatHotkeyForPlatform("Mod+Shift+V", "windows"));
    }
  });
});

describe("SSR-visible shortcut labels", () => {
  test("stay identical for every registered shortcut and platform pair", () => {
    const hotkeys = Object.values(HOTKEYS);

    for (const hotkey of hotkeys) {
      for (const serverPlatform of HOTKEY_PLATFORMS) {
        expect(
          resolveHydrationSafeHotkeyPlatform({
            status: "pre-mount",
            detected: serverPlatform,
          }),
        ).toBe(SSR_HOTKEY_PLATFORM);
        const serverLabel = formatHotkeyForPlatform(
          hotkey,
          resolveHydrationSafeHotkeyPlatform({
            status: "pre-mount",
            detected: serverPlatform,
          }),
        );

        for (const clientPlatform of HOTKEY_PLATFORMS) {
          expect(
            resolveHydrationSafeHotkeyPlatform({
              status: "mounted",
              detected: clientPlatform,
            }),
          ).toBe(clientPlatform);
          const firstClientLabel = formatHotkeyForPlatform(
            hotkey,
            resolveHydrationSafeHotkeyPlatform({
              status: "pre-mount",
              detected: clientPlatform,
            }),
          );
          const mountedClientLabel = formatHotkeyForPlatform(
            hotkey,
            resolveHydrationSafeHotkeyPlatform({
              status: "mounted",
              detected: clientPlatform,
            }),
          );

          expect(firstClientLabel).toBe(serverLabel);
          expect(mountedClientLabel).toBe(
            formatHotkeyForPlatform(hotkey, clientPlatform),
          );
        }
      }
    }
  });
});

describe("no colliding shortcuts within a context", () => {
  // Kills the collision bug class through the SAME shared checker the runtime
  // rebind save-guard uses: the default registry must be collision-free in
  // every context.
  test("the default registry has no in-context collisions", () => {
    const collisions = findContextCollisions(
      collectShortcutCandidates(SHORTCUT_GROUPS),
      SHORTCUT_CONTEXTS,
    );
    expect(collisions).toEqual([]);
  });
});

test.each([
  { key: "x", writes: true },
  { key: "ř", writes: true },
  { key: "Dead", writes: true },
  { key: "Process", writes: true },
  { key: "@", ctrlKey: true, altKey: true, altGraph: true, writes: true },
  { key: "c", ctrlKey: true, writes: false },
  { key: "c", metaKey: true, writes: false },
  { key: " ", writes: false },
  { key: "Enter", writes: false },
  { key: "ArrowDown", writes: false },
])(
  "$key writes text: $writes",
  ({ key, writes, altGraph = false, ...modifiers }) => {
    expect(
      writesText({
        altKey: false,
        ctrlKey: false,
        metaKey: false,
        ...modifiers,
        getModifierState: (name) => name === "AltGraph" && altGraph,
        key,
      }),
    ).toBe(writes);
  },
);
