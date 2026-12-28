import { expect, test } from "@playwright/test";

import {
  findCoveredWords,
  findSetupFaults,
  readMainActionPlace,
} from "@stll/ui/setup-screen-checks";

import { openTaskPane } from "./task-pane";

/** The narrowest pane Outlook opens, and one a person widened. */
const WIDTHS = [320, 420] as const;

for (const width of WIDTHS) {
  test(`the signed-out pane is a setup screen, and stays one after a closed sign-in (${String(width)}px)`, async ({
    page,
  }) => {
    await openTaskPane(page, { dialogs: "supported", start: "later", width });
    const pane = page.locator("body");
    await expect(
      page.getByRole("heading", {
        level: 1,
        name: "File emails to their matter",
      }),
    ).toBeVisible();
    await expect.poll(async () => await findSetupFaults(pane)).toEqual([]);
    await expect.poll(async () => await findCoveredWords(pane)).toEqual([]);
    const place = await readMainActionPlace(pane);

    await page.locator("[data-step-action=primary]").click();
    await expect(page.getByRole("alert")).toContainText("was closed");
    expect(await findSetupFaults(pane)).toEqual([]);
    expect(await readMainActionPlace(pane)).toBe(place);
  });
}

test("an Outlook that cannot open the sign-in says so before the click", async ({
  page,
}) => {
  await openTaskPane(page, {
    dialogs: "unsupported",
    start: "later",
    width: 320,
  });
  await expect(page.getByRole("alert")).toContainText("Update Outlook");
  await expect(page.locator("[data-step-action=primary]")).toBeDisabled();
});
