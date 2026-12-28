import { expect, test } from "@playwright/test";

import {
  exerciseGroupOrder,
  FINAL_ORDER,
  groupChips,
} from "../clipboard-group-order";
import {
  openSettingsWindow,
  unexpectedNativeCalls,
  WINDOW_VARIANTS,
} from "./desktop-window-harness";
import { CLIPBOARD_SETTINGS } from "./fixtures/desktop-window-snapshots";

test("Mac Settings keeps clipboard group order after drag, arrow and menu", async ({
  page,
}) => {
  await openSettingsWindow(page, "general", {
    ...WINDOW_VARIANTS[0],
    clipboardSettings: {
      ...CLIPBOARD_SETTINGS,
      groups: [],
    },
  });
  await exerciseGroupOrder(page);
  await page.locator("button[data-page=general]").click();
  await expect(groupChips(page)).toHaveCount(0);
  await page.locator("button[data-page=clipboard]").click();
  await expect(groupChips(page)).toHaveText(FINAL_ORDER);
  expect(await unexpectedNativeCalls(page)).toEqual([]);
});
