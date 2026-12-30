import type { Page } from "@playwright/test";

import messages from "../../src/i18n/langs/en.json" with { type: "json" };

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

/** Asks to delete the matter in its open details, types its name and confirms. */
export const deleteMatterFromInfo = async (
  page: Page,
  matterName: string,
  options?: ClickOptions,
) => {
  const { deleteMatter, deleteWorkspace } = messages.workspaces;
  await page
    .getByRole("button", { name: deleteWorkspace, exact: true })
    .click(options);
  const dialog = page.getByRole("alertdialog", { name: matterName });
  await dialog
    .getByRole("textbox", { name: deleteMatter.typeName, exact: true })
    .fill(matterName);
  await dialog
    .getByRole("button", { name: deleteWorkspace, exact: true })
    .click(options);
};

/** The overview's list of what is due; its heading also counts the tasks. */
export const matterAgendaHeading = (page: Page) =>
  page.getByRole("heading", { name: /^Upcoming agenda/u });

export const matterAgenda = (page: Page) =>
  page.locator("section").filter({ has: matterAgendaHeading(page) });
