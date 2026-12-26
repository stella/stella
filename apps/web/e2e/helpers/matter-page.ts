import type { Page } from "@playwright/test";

type ClickOptions = { timeout?: number };

/** The matter's "…" in the top bar, which holds what can be done with it. */
export const matterActions = (page: Page) =>
  page.getByRole("button", { name: "Matter actions", exact: true });

/** Opens the matter's own details from its "…". */
export const openMatterInfo = async (page: Page, options?: ClickOptions) => {
  await matterActions(page).click(options);
  await page
    .getByRole("menuitem", { name: "Matter info", exact: true })
    .click(options);
};

/** The overview's list of what is due; its heading also counts the tasks. */
export const matterAgendaHeading = (page: Page) =>
  page.getByRole("heading", { name: /^Upcoming agenda/u });

export const matterAgenda = (page: Page) =>
  page.locator("section").filter({ has: matterAgendaHeading(page) });
