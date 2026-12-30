import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import type { DesktopAccountSnapshot } from "../../src/shared/rpc";
import { SETTINGS_WINDOW_MIN_WIDTH } from "../desktop-window-sizes";
import {
  openSettingsWindow,
  unexpectedNativeCalls,
} from "./desktop-window-harness";
import { ACCOUNT } from "./fixtures/desktop-window-snapshots";

test.use({ deviceScaleFactor: 2 });

test.afterEach(async ({ page }) => {
  expect(await unexpectedNativeCalls(page)).toEqual([]);
});

const LONG_HOST = "stella.legal-department.long-example-firm.example.test";

/** Every account state the sidebar draws a status line for. */
const ACCOUNT_STATES = [
  { name: "linked", account: ACCOUNT },
  { name: "expired", account: { server: ACCOUNT.server, status: "expired" } },
  {
    name: "attention",
    account: { server: ACCOUNT.server, status: "reconnectRequired" },
  },
  {
    name: "not linked",
    account: { server: ACCOUNT.server, status: "disconnected" },
  },
  // Reading the account failed: a status without a host.
  { name: "unavailable", account: null },
] as const satisfies readonly {
  name: string;
  account: DesktopAccountSnapshot | null;
}[];

const withServer = (
  account: DesktopAccountSnapshot | null,
  server: string,
): DesktopAccountSnapshot | null =>
  account === null ? null : { ...account, server };

/** The status line's box and whether its word was cut. */
const statusLine = async (page: Page) =>
  page.locator("[data-slot=sidebar-account-status]").evaluate((line) => {
    const word = line.lastElementChild;
    const button = line.closest("button");
    return {
      // Inside its button, and nothing in it hidden behind an ellipsis.
      inside:
        button !== null &&
        line.getBoundingClientRect().right <=
          button.getBoundingClientRect().right + 0.5,
      lines: Math.round(
        line.getBoundingClientRect().height /
          Number.parseFloat(getComputedStyle(line).lineHeight),
      ),
      statusCut:
        word instanceof HTMLElement && word.scrollWidth > word.clientWidth,
      text: line.textContent,
    };
  });

for (const { name, account } of ACCOUNT_STATES) {
  for (const width of [SETTINGS_WINDOW_MIN_WIDTH, 760]) {
    test(`the sidebar's ${name} status reads whole at ${width} px`, async ({
      page,
    }) => {
      await openSettingsWindow(page, "about", {
        account: withServer(account, `https://${LONG_HOST}`),
        language: "en",
        platform: "mac",
        scheme: "light",
        width,
      });
      if (name === "linked") {
        await expect(
          page.locator("[data-slot=sidebar-account-status]"),
        ).toHaveCSS("position", "absolute");
        await expect(
          page.locator("[data-sidebar-account]"),
        ).toHaveAccessibleName(/Connected/u);
        return;
      }
      await expect(
        page.locator("[data-slot=sidebar-account-status]"),
      ).toBeVisible();

      const line = await statusLine(page);
      // A long status wraps under its dot rather than being cut.
      expect(line.statusCut).toBe(false);
      expect(line.inside).toBe(true);
      expect(line.lines).toBeLessThanOrEqual(2);
      // The host is on General, never in the sidebar.
      expect(line.text).not.toContain(LONG_HOST);
      // The footer is the account alone; appearance is chosen on General.
      await expect(
        page.locator("[data-slot=sidebar-footer]").getByRole("button"),
      ).toHaveCount(1);
    });
  }
}

test("a long name stays on one row with its link status in the accessible name", async ({
  page,
}) => {
  await openSettingsWindow(page, "about", {
    account: {
      ...ACCOUNT,
      account: {
        ...ACCOUNT.account,
        name: "Alexandra Konstantinopolská-Wittelsbachová",
      },
    },
    language: "en",
    platform: "mac",
    scheme: "light",
    width: SETTINGS_WINDOW_MIN_WIDTH,
  });
  const button = page.locator("button[data-sidebar-account]");
  const name = button.locator("[data-slot=truncated-text]").first();
  await expect(name).toHaveText("Alexandra Konstantinopolská-Wittelsbachová");
  const box = await name.evaluate((element) => ({
    cut: element.scrollWidth > element.clientWidth,
    height: element.getBoundingClientRect().height,
    lineHeight: Number.parseFloat(getComputedStyle(element).lineHeight),
  }));
  expect(box.cut).toBe(true);
  expect(box.height).toBeLessThanOrEqual(box.lineHeight + 1);
  await expect(button).toHaveAccessibleName(/Connected/u);
});
