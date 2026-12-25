import type { Page } from "@playwright/test";

import {
  PLAYWRIGHT_EXPECT_TIMEOUT_2_SECONDS_MS,
  PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
} from "../helpers/wait-budgets";
import "@tanstack/react-router";

import { appShellNavigationLink } from "../helpers/app-shell";
import { setPresentationPrefs } from "../helpers/presentation-prefs";
import { expect, test } from "../helpers/test";

const cases = [
  { path: "/workspaces", listPath: "/v1/workspaces" },
  { path: "/contacts", listPath: "/v1/contacts" },
] as const;

// The router slice this spec patches; AnyRouter types it as any.
type HeldRoute = {
  options: { loader?: (context: unknown) => unknown };
  update: (options: { loader: (context: unknown) => unknown }) => void;
};
type HeldRouter = { routesById: Record<string, HeldRoute | undefined> };

const holdProtectedLoader = async (page: Page, path: string) => {
  await page.evaluate((targetPath) => {
    const router = window.__TSR_ROUTER__ as unknown as HeldRouter | undefined;
    const route = router?.routesById["/_protected"];
    const original = route?.options.loader;
    if (route === undefined || typeof original !== "function") {
      throw new Error("The production protected route loader must exist");
    }
    const child = router?.routesById[`/_protected${targetPath}/`];
    const originalChild = child?.options.loader;
    if (child === undefined || typeof originalChild !== "function") {
      throw new Error("The production page route loader must exist");
    }
    const gate = Promise.withResolvers<undefined>();
    window.addEventListener(
      "release-protected-loader",
      () => gate.resolve(undefined),
      {
        once: true,
      },
    );
    window.addEventListener(
      "restore-protected-loader",
      () => {
        gate.resolve(undefined);
        route.update({ loader: original });
        child.update({ loader: originalChild });
        delete document.documentElement.dataset["parentLoaderHeld"];
        delete document.documentElement.dataset["parentLoaderSettled"];
        delete document.documentElement.dataset["pageLoaderState"];
      },
      { once: true },
    );
    route.update({
      loader: async (context: Parameters<typeof original>[0]) => {
        const result = await original(context);
        document.documentElement.dataset["parentLoaderHeld"] = "true";
        await gate.promise;
        document.documentElement.dataset["parentLoaderSettled"] = "true";
        return result;
      },
    });
    child.update({
      loader: async (context: Parameters<typeof originalChild>[0]) => {
        document.documentElement.dataset["pageLoaderState"] = "running";
        const result = await originalChild(context);
        document.documentElement.dataset["pageLoaderState"] = "settled";
        return result;
      },
    });
  }, path);
};

const holdRequest = async (page: Page, path: string) => {
  const gate = Promise.withResolvers<undefined>();
  let requested = false;
  await page.route(
    (url) => url.pathname === path,
    async (route) => {
      requested = true;
      await gate.promise;
      await route.continue();
    },
  );
  return { requested: () => requested, release: () => gate.resolve(undefined) };
};

const expectSingleShell = async (page: Page) => {
  // Count the pending column and mounted sidebar with the same shell census.
  // Both are read once: a second shell must not show even for a moment.
  const sidebarsNow = await page
    .locator(
      '[data-slot="sidebar"]:visible, [data-slot="pending-sidebar"]:visible',
    )
    .count();
  expect(sidebarsNow).toBe(1);
  // Exclude hidden wordmarks without hiding a second rendered logo.
  const logosNow = await page
    .locator('svg[viewBox="0 0 573 151"]:visible')
    .count();
  expect(logosNow).toBe(1);
};

for (const { path, listPath } of cases) {
  test(`${path} keeps one app shell throughout delayed parent and page loaders`, async ({
    baseURL,
    page,
  }) => {
    if (baseURL === undefined) {
      throw new Error("Pending shell requires a base URL");
    }
    await setPresentationPrefs({
      context: page.context(),
      url: baseURL,
      patch: { sidebarOpen: true },
    });
    await page.goto("/knowledge", { waitUntil: "commit" });
    await expect(appShellNavigationLink(page, path)).toBeVisible({
      timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
    });
    await expectSingleShell(page);
    const list = await holdRequest(page, listPath);
    const content = page.locator('[data-slot="workspace-shell-content"]');
    // The start page may still be loading when the link is clicked. While the
    // target suspends, React keeps that page's tree mounted under
    // `display: none`, skeletons included, ahead of the fallback in the DOM.
    // Only a skeleton on screen counts as the target's loading view, and the
    // start page must be off screen.
    const pendingSkeleton = content
      .locator('[data-slot="skeleton"]:visible')
      .first();
    const startPage = content.locator(
      '[data-slot="intelligence-library-toolbar"]:visible',
    );
    await holdProtectedLoader(page, path);

    try {
      // Navigate through the mounted app, using its real route tree and frame.
      await appShellNavigationLink(page, path).click();
      await expect(page.locator("html")).toHaveAttribute(
        "data-parent-loader-held",
        "true",
      );
      await expect.poll(list.requested).toBe(true);
      await expect(page).toHaveURL(new RegExp(`${path}/?(?:\\?.*)?$`, "u"));
      await expect(startPage).toHaveCount(0);
      await expect(pendingSkeleton).toBeVisible();
      await expectSingleShell(page);

      await page.evaluate(() =>
        window.dispatchEvent(new Event("release-protected-loader")),
      );
      await expect(page.locator("html")).toHaveAttribute(
        "data-parent-loader-settled",
        "true",
        { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_2_SECONDS_MS },
      );
      // The router can retain the parent fallback until its child settles.
      // Prove the actual page loader remains in flight instead of requiring
      // a particular route-specific toolbar to have replaced that fallback.
      await expect(page.locator("html")).toHaveAttribute(
        "data-page-loader-state",
        "running",
        { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_2_SECONDS_MS },
      );
      await expect(startPage).toHaveCount(0);
      await expect(pendingSkeleton).toBeVisible({
        timeout: PLAYWRIGHT_EXPECT_TIMEOUT_2_SECONDS_MS,
      });
      await expectSingleShell(page);

      const listResponse = page.waitForResponse(
        (response) => new URL(response.url()).pathname === listPath,
      );
      list.release();
      expect((await listResponse).ok()).toBe(true);
      await expect(page.locator("html")).toHaveAttribute(
        "data-page-loader-state",
        "settled",
      );
      await expect(
        content
          .locator("input[placeholder]:enabled, [data-slot=empty-screen]")
          .first(),
      ).toBeVisible();
      await expect(content.locator("input[placeholder]:disabled")).toHaveCount(
        0,
      );
      await expect(page).toHaveURL(new RegExp(`${path}/?(?:\\?.*)?$`, "u"));
      await expectSingleShell(page);
    } finally {
      list.release();
      await page.evaluate(() =>
        window.dispatchEvent(new Event("restore-protected-loader")),
      );
    }
  });
}
