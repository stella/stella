import type { Page } from "@playwright/test";
import { expect } from "@playwright/test";
import * as v from "valibot";

import { expectDisjointTapTargets } from "@stll/ui/tap-targets";

import { apiGet } from "../helpers/api";
import { matterActions } from "../helpers/matter-page";
import { watchApiActivity } from "../helpers/network";
import { test } from "../helpers/storm-watch-fixture";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";

// The densest rows of the app on a phone: the matters toolbar, a matter's
// header with its view strip, and the chat composer's controls. Under a coarse
// pointer a control's touch area reaches past its box; it must never cover a
// neighbour, so a tap on any control's edge reaches that control, at the
// narrowest phone widths and in either direction of writing.

const mattersSchema = v.object({
  workspaces: v.array(v.object({ id: v.string(), name: v.string() })),
});

const settle = async (page: Page, ready: () => Promise<void>) => {
  const network = watchApiActivity(page);
  try {
    await ready();
    await network.waitForQuiet({
      idleMs: 500,
      minimumObservationMs: 1000,
      timeoutMs: 15_000,
    });
  } finally {
    network.detach();
  }
};

const expectPageTapsDisjoint = async (page: Page, label: string) => {
  for (const width of [375, 390]) {
    await page.setViewportSize({ width, height: 740 });
    for (const dir of ["ltr", "rtl"] as const) {
      // The document's direction; the view strip follows the interface
      // language instead and stays as it is.
      await page.evaluate(async (direction) => {
        document.documentElement.dir = direction;
        // Two frames: the new direction is laid out before taps are sampled.
        await new Promise<void>((resolve) => {
          requestAnimationFrame(() => {
            requestAnimationFrame(() => {
              resolve();
            });
          });
        });
      }, dir);
      await expectDisjointTapTargets(
        page.locator("body"),
        `${label}, ${String(width)}px, ${dir}`,
      );
    }
  }
};

test("the matters toolbar keeps each control's taps", async ({ page }) => {
  await page.goto("/workspaces", { waitUntil: "domcontentloaded" });
  await settle(page, async () => {
    await expect(page.getByRole("button", { name: "Sort" })).toBeVisible({
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
    });
  });
  await expectPageTapsDisjoint(page, "matters");
});

test("a matter's header and view strip keep each control's taps", async ({
  page,
}) => {
  const { workspaces } = v.parse(
    mattersSchema,
    await apiGet(page.request, "/workspaces"),
  );
  const matter = workspaces.at(0);
  if (matter === undefined) {
    throw new Error("the stack holds no matter to open");
  }
  await page.goto(`/workspaces/${matter.id}`, {
    waitUntil: "domcontentloaded",
  });
  await settle(page, async () => {
    await expect(matterActions(page)).toBeVisible({
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
    });
  });
  await expectPageTapsDisjoint(page, "matter");
});

test("the chat composer's controls keep each control's taps", async ({
  page,
}) => {
  await page.goto("/chat/new", { waitUntil: "domcontentloaded" });
  await settle(page, async () => {
    await expect(page.getByRole("textbox").first()).toBeVisible({
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
    });
  });
  await expectPageTapsDisjoint(page, "chat composer");
});
