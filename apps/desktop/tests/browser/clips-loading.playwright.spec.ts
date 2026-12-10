import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { isClipboardSnapshot } from "../../src/clipboard/clipboard-types";
import type { ClipboardSnapshot } from "../../src/clipboard/clipboard-types";
import enMessages from "../../src/i18n/langs/en.json" with { type: "json" };
import { installTauriIpc } from "./tauri-ipc";

const SNAPSHOT = {
  revision: 3,
  captureStatus: "active",
  groupLimit: 24,
  groups: [],
  items: [
    {
      copiedAt: "2026-09-08T05:00:00.000Z",
      groupId: null,
      groupedAt: null,
      id: "clip-1",
      name: null,
      plainText: "Clause 4 survives termination",
      sourceApp: null,
      type: "text",
    },
  ],
  persistence: { imageCleanup: "idle", status: "encrypted" },
  retention: "month",
  screenCapture: "hidden",
  sourceAppExclusionLimit: 128,
  sourceAppExclusions: [],
  sourceAppVisuals: [],
  welcomeStatus: "completed",
} satisfies ClipboardSnapshot;

const EMPTY_TEXT = enMessages.clipboard.emptyDescription;

/**
 * Opens the Clips window with the history read held until the spec answers
 * it, and records whether the empty-history text was ever on screen.
 */
const openWithHeldSnapshot = async (page: Page) => {
  expect(isClipboardSnapshot(SNAPSHOT)).toBe(true);
  await page.addInitScript((emptyText) => {
    const seen = { empty: false };
    Object.assign(window, { __clipsEmptySeen: seen });
    new MutationObserver(() => {
      // The observer starts before the page has a body.
      if (document.documentElement.textContent.includes(emptyText)) {
        seen.empty = true;
      }
    }).observe(document, {
      characterData: true,
      childList: true,
      subtree: true,
    });
  }, EMPTY_TEXT);
  await installTauriIpc(page, {
    windowLabel: "clipboard",
    unhandled: "resolveUndefined",
    arg: SNAPSHOT,
    handlers: (snapshot) => {
      const held = Promise.withResolvers<unknown>();
      Object.assign(window, {
        __clipsSnapshot: {
          fail: () => held.reject(new TypeError("history read failed")),
          release: () => held.resolve(structuredClone(snapshot)),
        },
      });
      return {
        clipboard_get_snapshot: async () => await held.promise,
        get_desktop_appearance: () => "system",
        get_desktop_language: () => "en",
        registry_get_state: () => ({ status: "disconnected" }),
      };
    },
  });
  await page.goto("/");
};

const answerSnapshot = async (page: Page, outcome: "fail" | "release") => {
  await page.evaluate((key) => {
    const control: unknown = Reflect.get(window, "__clipsSnapshot");
    const settle: unknown =
      typeof control === "object" && control !== null
        ? Reflect.get(control, key)
        : undefined;
    if (typeof settle !== "function") {
      throw new TypeError("The held history read is not installed");
    }
    Reflect.apply(settle, undefined, []);
  }, outcome);
};

const emptyTextWasShown = async (page: Page) =>
  await page.evaluate(() => {
    const seen: unknown = Reflect.get(window, "__clipsEmptySeen");
    if (typeof seen !== "object" || seen === null) {
      throw new TypeError("The empty-state observer is not installed");
    }
    const empty: unknown = Reflect.get(seen, "empty");
    return empty === true;
  });

test("Clips shows placeholder cards until its history arrives, never the empty state", async ({
  page,
}) => {
  await openWithHeldSnapshot(page);
  const loading = page.getByRole("status", {
    name: enMessages.clipboard.loadingClips,
  });
  await expect(loading).toBeVisible();
  await expect(page.getByText(EMPTY_TEXT)).toHaveCount(0);

  await answerSnapshot(page, "release");
  await expect(page.getByText("Clause 4 survives termination")).toBeVisible();
  await expect(loading).toHaveCount(0);
  expect(await emptyTextWasShown(page)).toBe(false);
});

test("Clips shows the read error, not endless placeholders, when its history cannot be read", async ({
  page,
}) => {
  await openWithHeldSnapshot(page);
  const loading = page.getByRole("status", {
    name: enMessages.clipboard.loadingClips,
  });
  await expect(loading).toBeVisible();

  await answerSnapshot(page, "fail");
  await expect(
    page
      .getByRole("alert")
      .filter({ hasText: enMessages.clipboard.errorReadHistory }),
  ).toBeVisible();
  await expect(loading).toHaveCount(0);
});
