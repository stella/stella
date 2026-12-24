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
  const row = page
    .locator("span", { hasText: new RegExp(`^${label}$`, "u") })
    .first()
    .locator("xpath=..");
  await row.getByRole("button").click(ready);
  const input = row.getByRole("textbox");
  await expect(input).toBeVisible(ready);
  await input.fill(value);
  const [saved] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname.replace(/\/$/u, "") ===
          `/v1/contacts/${contactId}`,
      ready,
    ),
    input.press("Enter"),
  ]);
  expect(saved.ok()).toBe(true);
  await expect(row.getByRole("button")).toContainText(value, ready);
};
