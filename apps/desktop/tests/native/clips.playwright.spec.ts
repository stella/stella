import { expect } from "@playwright/test";
import type { Page } from "@playwright/test";

import { test } from "./desktop-app";

const CLAUSE = "The tenant returns the keys on the last day of the lease.";
const ADDRESS = "Example Street 12, 110 00 Prague";

const clips = (page: Page) =>
  page.getByRole("list", { name: "Clipboard timeline" }).getByRole("listitem");

test("text copied in another program is found again and copied back, also after a crash", async ({
  app,
  computer,
}) => {
  let window = await app.start();

  await test.step("the first start ends with one click", async () => {
    await window.getByRole("button", { name: "Start copying" }).click();
    await expect(
      window.getByRole("button", { name: "Start copying" }),
    ).toBeHidden();
  });

  await test.step("both copies made elsewhere appear, newest first", async () => {
    computer.copy(CLAUSE);
    await expect(clips(window)).toHaveCount(1);
    computer.copy(ADDRESS);
    await expect(clips(window)).toHaveCount(2);
    await expect(clips(window).nth(0)).toContainText(ADDRESS);
    await expect(clips(window).nth(1)).toContainText(CLAUSE);
  });

  await test.step("the older one is found and copied back", async () => {
    await window
      .getByPlaceholder("Search clipboard history")
      .fill("returns the keys");
    await expect(clips(window)).toHaveCount(1);
    await clips(window)
      .filter({ hasText: CLAUSE })
      .getByRole("button", { name: "Copy item 1" })
      .click();
    await expect.poll(() => computer.clipboard()).toBe(CLAUSE);
  });

  await test.step("history survives a crash and stays on this computer", async () => {
    await app.kill();
    window = await app.start();
    await expect(clips(window)).toHaveCount(2);
    await expect(clips(window).filter({ hasText: CLAUSE })).toHaveCount(1);
    await expect(
      window.getByRole("status", {
        name: /^Encrypted storage is unavailable/u,
      }),
    ).toHaveCount(0);
  });

  await test.step("the shortcut brings the window back after a copy hid it", async () => {
    await clips(window)
      .filter({ hasText: ADDRESS })
      .getByRole("button", { name: /^Copy item/u })
      .click();
    await expect.poll(() => computer.clipboard()).toBe(ADDRESS);
    computer.pressClipsShortcut();
    await clips(window)
      .filter({ hasText: CLAUSE })
      .getByRole("button", { name: /^Copy item/u })
      .click();
    await expect.poll(() => computer.clipboard()).toBe(CLAUSE);
  });
});
