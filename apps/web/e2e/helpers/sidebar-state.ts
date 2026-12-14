import type { BrowserContext, Page } from "@playwright/test";
import { panic } from "better-result";

import { SIDEBAR_STATE_VALUES } from "../../src/components/sidebar/sidebar-state-cookie";
import { setPresentationPrefs } from "./presentation-prefs";

export const sidebarToggle = (page: Page) =>
  page.locator('[data-slot="sidebar-header"] [data-sidebar="trigger"]');

type SeedSidebarStateOptions = {
  baseURL: string | undefined;
  context: BrowserContext;
  state: (typeof SIDEBAR_STATE_VALUES)[keyof typeof SIDEBAR_STATE_VALUES];
};

export const seedSidebarState = async ({
  baseURL,
  context,
  state,
}: SeedSidebarStateOptions) =>
  setPresentationPrefs({
    context,
    url:
      baseURL ??
      panic("Set the Playwright baseURL so the sidebar cookie has an origin"),
    patch: { sidebarOpen: state === SIDEBAR_STATE_VALUES.expanded },
  });
