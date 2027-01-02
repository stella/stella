import { type APIRequestContext, expect, type Page } from "@playwright/test";

import { apiWrite } from "./api";

const INTERACTION_TIMEOUT_MS = 1000;
/** What a page may take to start; what a test checks keeps its own limit. */
export const HYDRATION_TIMEOUT_MS = 30_000;

/** The names of everything this person finds by `query`, in every matter. */
export const searchTitles = async (
  request: APIRequestContext,
  query: string,
) => {
  const { hits } = await apiWrite(request, {
    method: "post",
    path: "v1/search",
    body: {
      query,
      workspaceIds: [],
      types: [],
      kinds: [],
      editedByUserIds: [],
      mimeTypes: [],
    },
  });
  return hits.map(({ title }) => title).toSorted();
};

const SEARCH_INPUT = '[data-slot="command-input"]';

/** The open global search with its results and preview. */
export const globalSearchDialog = (page: Page) =>
  page.getByRole("dialog").filter({ has: page.locator(SEARCH_INPUT) });

/** The field of the global search. A page's own pickers are comboboxes too. */
export const globalSearchInput = (page: Page) =>
  globalSearchDialog(page).locator(SEARCH_INPUT);

/** What the global search offers: results, recent files and actions. */
export const globalSearchOptions = (page: Page) =>
  globalSearchDialog(page).getByRole("option");

/** Opens the global search from the keyboard and returns its input. */
export const openGlobalSearch = async (page: Page) => {
  await expect(page.locator('[data-slot="sidebar"]')).toBeVisible({
    timeout: HYDRATION_TIMEOUT_MS,
  });
  await page.keyboard.press("ControlOrMeta+k");

  const input = globalSearchInput(page);
  await expect(input).toBeVisible({ timeout: HYDRATION_TIMEOUT_MS });
  return input;
};

/** Opens the global-search date picker despite a public route's hydration remount. */
export const openGlobalSearchDatePicker = async (page: Page) => {
  const searchButton = page
    .locator('[data-slot="sidebar"]')
    .getByRole("button", { name: /search|hledat/iu });
  const filters = globalSearchDialog(page).getByRole("button", {
    name: /^(filters|filtry)$/iu,
  });
  const customRangeChoice = page.getByRole("checkbox", {
    name: /custom range|vlastní rozsah/iu,
  });
  const datePickerTrigger = page
    .getByRole("button", { name: /select date|vybrat datum/iu })
    .first();
  const dayGrid = page.locator('[role="gridcell"]').first();

  // Public routes expose SSR controls before React has attached handlers. The
  // browser-context remount can also close a dialog opened during hydration,
  // so retry the whole interaction instead of only the final popover click.
  await expect(async () => {
    if (await dayGrid.isVisible()) {
      return;
    }
    if (await datePickerTrigger.isVisible()) {
      if ((await datePickerTrigger.getAttribute("aria-expanded")) !== "true") {
        await datePickerTrigger.click({ timeout: INTERACTION_TIMEOUT_MS });
      }
    } else if (await customRangeChoice.isVisible()) {
      await customRangeChoice.check({ timeout: INTERACTION_TIMEOUT_MS });
    } else if (await filters.isVisible()) {
      await filters.click({ timeout: INTERACTION_TIMEOUT_MS });
    } else {
      await searchButton.click({ timeout: INTERACTION_TIMEOUT_MS });
    }
    await expect(dayGrid).toBeVisible({ timeout: INTERACTION_TIMEOUT_MS });
  }).toPass({ timeout: HYDRATION_TIMEOUT_MS });
};
