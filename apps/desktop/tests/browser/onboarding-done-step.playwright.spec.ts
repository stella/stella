import { expect, type Page, test } from "@playwright/test";
import { readFileSync } from "node:fs";
import path from "node:path";

import tauriConfig from "../../src-tauri/tauri.conf.json" with { type: "json" };
import en from "../../src/i18n/langs/en.json" with { type: "json" };
import {
  ONBOARDING_STEPS,
  SCREEN_EDGES,
} from "../../src/onboarding/onboarding-types";
import type {
  OnboardingSnapshot,
  TrayLocation,
} from "../../src/onboarding/onboarding-types";
import {
  openOnboardingWindow,
  TRAY_MENU,
  unexpectedNativeCalls,
} from "./desktop-window-harness";
import { PERMISSIONS } from "./fixtures/desktop-window-snapshots";
import { tauriInvocations } from "./tauri-ipc";

const done = (trayLocation: TrayLocation | null): OnboardingSnapshot => ({
  activityAvailable: true,
  clipboardAvailable: true,
  activityPermissions: ["accessibility"],
  dictationAvailable: false,
  dictationPermissions: [],
  linked: true,
  mode: { type: "tour" },
  step: "done",
  steps: [...ONBOARDING_STEPS],
  trayLocation,
  trayMenu: TRAY_MENU,
  menuBarIcons: {
    battery: null,
    controlCenter: null,
    search: null,
    wifi: null,
  },
  taskbarDate: null,
});

const MAC = { language: "en", platform: "mac", scheme: "light" } as const;

/** What the native side hands to the system for the icon. */
const TRAY_ICON = path.join(
  import.meta.dirname,
  "../../src-tauri",
  tauriConfig.app.trayIcon.iconPath,
);

test.afterEach(async ({ page }) => {
  expect(await unexpectedNativeCalls(page)).toEqual([]);
});

test("on Windows the last step draws the shipped icon and the date as Windows writes it", async ({
  page,
}) => {
  await openOnboardingWindow(
    page,
    {
      ...done({ along: 0.94, edge: "bottom" }),
      taskbarDate: "2026. 12. 23.",
    },
    { ...MAC, platform: "windows" },
  );

  const bar = page.locator("[data-tray-bar]");
  await expect(bar.getByText("2026. 12. 23.", { exact: true })).toBeVisible();
  const drawn = await bar
    .locator("[data-tray-icon] img")
    .evaluate(async (icon: HTMLImageElement) => {
      const file = await fetch(icon.src, { signal: AbortSignal.timeout(5000) });
      return [...new Uint8Array(await file.arrayBuffer())];
    });
  expect(Buffer.from(drawn).equals(readFileSync(TRAY_ICON))).toBe(true);
});

const readDrawing = async (page: Page) => {
  await expect(page.locator("[data-tray-icon]")).toBeVisible();
  return await page.evaluate(() => {
    const icon = document.querySelector("[data-tray-icon]");
    const bar = document.querySelector("[data-tray-bar]");
    const menu = document.querySelector("[data-tray-menu]");
    const frame = bar?.parentElement;
    if (!icon || !bar || !menu || !frame) {
      return null;
    }
    const box = frame.getBoundingClientRect();
    const iconBox = icon.getBoundingClientRect();
    const barBox = bar.getBoundingClientRect();
    const vertical = barBox.height > barBox.width;
    const centre = (rect: DOMRect) =>
      vertical ? rect.top + rect.height / 2 : rect.left + rect.width / 2;
    const edges = vertical
      ? [
          { edge: "left", distance: barBox.left - box.left },
          { edge: "right", distance: box.right - barBox.right },
        ]
      : [
          { edge: "top", distance: barBox.top - box.top },
          { edge: "bottom", distance: box.bottom - barBox.bottom },
        ];
    const inside = (rect: DOMRect) =>
      rect.left >= box.left - 0.5 &&
      rect.right <= box.right + 0.5 &&
      rect.top >= box.top - 0.5 &&
      rect.bottom <= box.bottom + 0.5;
    // Where the other status items sit, seen from the app's own icon.
    const others = [...bar.children].filter((child) => child !== icon);
    const before = others.filter(
      (child) => centre(child.getBoundingClientRect()) < centre(iconBox),
    );
    return {
      edge: edges.toSorted((a, b) => a.distance - b.distance).at(0)?.edge,
      iconInside: inside(iconBox),
      menuInside: inside(menu.getBoundingClientRect()),
      others: others.length,
      othersBefore: before.length,
    };
  });
};

const POSITIONS_BY_EDGE = {
  top: [0, 0.2, 0.78, 1],
  bottom: [0, 0.2, 0.94, 1],
  left: [0, 0.8, 1],
  right: [0, 0.8, 1],
} as const satisfies Record<TrayLocation["edge"], readonly number[]>;

for (const edge of SCREEN_EDGES) {
  for (const along of POSITIONS_BY_EDGE[edge]) {
    test(`the last step draws the icon on the edge the OS reports, its menu in view (${edge} ${along})`, async ({
      page,
    }) => {
      await openOnboardingWindow(page, done({ edge, along }), MAC);

      const drawing = await readDrawing(page);

      expect(drawing?.edge).toBe(edge);
      expect(drawing?.iconInside).toBe(true);
      expect(drawing?.menuInside).toBe(true);
      // The status items gather at the end of a horizontal bar the OS
      // reports the icon near, so they follow it there and precede it at the
      // other; a vertical bar keeps them at the bottom.
      const horizontal = edge === "top" || edge === "bottom";
      expect(drawing?.others).toBeGreaterThan(0);
      expect(drawing?.othersBefore).toBe(
        horizontal && along < 0.5 ? drawing?.others : 0,
      );
    });
  }
}

test("an icon the OS cannot place is not drawn at a guessed position", async ({
  page,
}) => {
  await openOnboardingWindow(page, done(null), MAC);

  await expect(page.locator("[data-tray-icon]")).toHaveCount(0);
  await expect(page.getByText(en.onboarding.doneBodyMac)).toBeVisible();
});

test("the last step lists no clipboard where the organization turned it off", async ({
  page,
}) => {
  await openOnboardingWindow(
    page,
    {
      ...done({ along: 0.8, edge: "top" }),
      clipboardAvailable: false,
      trayMenu: TRAY_MENU.map((group) =>
        group.filter(({ feature }) => feature !== "clipboard"),
      ),
    },
    MAC,
  );

  const ready = page.locator("main [data-slot=list-item-title]");
  await expect(
    ready.filter({ hasText: en.onboarding.howActivity }),
  ).toBeVisible();
  await expect(
    ready.filter({ hasText: en.onboarding.howClipboard }),
  ).toHaveCount(0);
});

test("the last step shows only the permissions no feature asks for itself", async ({
  page,
}) => {
  // Without dictation the native side reports no microphone row.
  await openOnboardingWindow(page, done({ along: 0.8, edge: "top" }), {
    ...MAC,
    permissions: PERMISSIONS,
  });

  await expect(page.getByText(en.onboarding.doneTitle)).toBeVisible();
  const rows = page.locator("[data-permission]");
  await expect(rows).toHaveCount(2);
  await expect(page.locator("[data-permission=notifications]")).toBeVisible();
  await expect(page.locator("[data-permission=openAtLogin]")).toBeVisible();
  // Activity asks for Accessibility beside what it enables.
  await expect(page.locator("[data-permission=accessibility]")).toHaveCount(0);
  expect(
    (await tauriInvocations(page)).filter(
      ({ command }) => command === "permissions_request",
    ),
  ).toEqual([]);
});
