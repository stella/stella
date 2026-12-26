import { expect, type Page } from "@playwright/test";

import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "./wait-budgets";

/**
 * The first request reaches the server and is carried out, but its reply never
 * arrives. Each request's key is collected, so a repeated request can be told
 * from a new one.
 */
export const loseFirstReply = async (
  page: Page,
  { method, path }: { method: string; path: string },
) => {
  const keys: (string | undefined)[] = [];
  await page.route(
    ({ pathname }) => pathname.replace(/\/$/u, "") === path,
    async (route) => {
      if (route.request().method() !== method) {
        await route.fallback();
        return;
      }
      keys.push(route.request().headers()["idempotency-key"]);
      if (keys.length > 1) {
        await route.fallback();
        return;
      }
      const committed = await route.fetch({
        timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
      });
      expect(committed.ok()).toBe(true);
      await route.abort("connectionreset");
    },
  );
  return keys;
};
