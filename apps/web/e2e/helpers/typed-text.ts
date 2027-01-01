import type { APIRequestContext, Page } from "@playwright/test";

import { apiPost } from "./api";
import { openSkillText } from "./skill-page";
import { expect } from "./test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "./wait-budgets";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };

export const TYPED_TEXT = "Call after the filing deadline";

export const typeIntoNewContact = async (page: Page) => {
  await page.goto("/contacts", { waitUntil: "commit" });
  await page
    .getByRole("button", { name: "New contact", exact: true })
    .click(ready);
  const field = page
    .getByRole("dialog", { name: "New contact" })
    .getByRole("textbox", { name: "First name" });
  await field.fill(TYPED_TEXT);
  return async () => await expect(field).toHaveValue(TYPED_TEXT, ready);
};

/** Editors that keep their text in different places. Each `type` leaves
 *  `TYPED_TEXT` there unsaved and returns the check that it still is. */
export const TYPED_TEXT_PLACES = [
  {
    place: "a skill",
    type: async (page: Page, request: APIRequestContext) => {
      const { id } = await apiPost<{ id: string }>(request, "/skills", {
        name: "Lease notice",
        description: "Check notice dates.",
        body: "Read the notice period.",
        scope: "private",
      });
      await page.goto(`/knowledge/tools/skills/${id}`, { waitUntil: "commit" });
      await openSkillText(page);
      const field = page.getByRole("textbox", {
        name: "Description",
        exact: true,
      });
      // The field saves once it loses the focus: that save never ends here.
      await page.route(`**/v1/skills/${id}`, async (route) => {
        if (route.request().method() === "GET") {
          await route.fallback();
        }
      });
      await page
        .getByRole("button", { name: "Description", exact: true })
        .click(ready);
      await field.fill(TYPED_TEXT, ready);
      return async () => await expect(field).toHaveValue(TYPED_TEXT, ready);
    },
  },
  {
    place: "a chat",
    type: async (page: Page) => {
      await page.goto("/chat/new", { waitUntil: "commit" });
      const field = page.getByRole("textbox", { name: /type your question/iu });
      await field.click(ready);
      await field.pressSequentially(TYPED_TEXT);
      return async () => await expect(field).toHaveText(TYPED_TEXT, ready);
    },
  },
  { place: "a form in a dialog", type: typeIntoNewContact },
] as const;
