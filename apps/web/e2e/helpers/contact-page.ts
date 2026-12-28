import { expect, type Page } from "@playwright/test";

import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "./wait-budgets";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };

type EditContactRowOptions = {
  page: Page;
  label: string;
  value: string;
  contactId: string;
};

/** Changes one row of the open contact and waits until it is saved. */
export const editContactRow = async ({
  page,
  label,
  value,
  contactId,
}: EditContactRowOptions) => {
  // A field with nothing in it waits behind "Add details".
  const add = page.getByRole("main").getByRole("button", {
    name: "Add details",
    exact: true,
  });
  const labels = page.locator("span", {
    hasText: new RegExp(`^${label}$`, "u"),
  });
  await expect(add.or(labels.first()).first()).toBeVisible(ready);
  if ((await labels.count()) === 0) {
    await add.click(ready);
  }
  const row = labels.first().locator("xpath=..");
  await row.getByRole("button").click(ready);
  const input = row.getByRole("textbox");
  await expect(input).toBeVisible(ready);
  await input.fill(value);
  // A colleague's change to another field refuses the first try; the page reads
  // the contact again and repeats the save, so only the accepted one counts.
  await Promise.all([
    page.waitForResponse(
      (response) =>
        response.ok() &&
        response.request().method() === "POST" &&
        new URL(response.url()).pathname.replace(/\/$/u, "") ===
          `/v1/contacts/${contactId}`,
      ready,
    ),
    input.press("Enter"),
  ]);
  await expect(row.getByRole("button")).toContainText(value, ready);
};

/** Asks to delete the open contact, from its menu of actions. */
export const openDeleteContact = async (page: Page) => {
  await page
    .getByRole("main")
    .getByRole("button", { name: "Actions", exact: true })
    .click(ready);
  await page
    .getByRole("menuitem", { name: "Delete contact", exact: true })
    .click(ready);
};
