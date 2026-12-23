import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";

const EARLY_CLICK_CASES = [
  {
    name: "case-law filters button",
    path: "/law/cases?country=cze",
    buttonName: /^Filters/u,
  },
  {
    name: "statutes filters button",
    path: "/law/cze/statutes",
    buttonName: /^Filters/u,
  },
  {
    name: "public tools filters button",
    path: "/tools",
    buttonName: /^Filters/u,
  },
] as const;

for (const { buttonName, name, path } of EARLY_CLICK_CASES) {
  test(`early click before hydration activates ${name}`, async ({ page }) => {
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
    const scripts = Promise.withResolvers<undefined>();

    // Hold back client application bundles while keeping SSR HTML and inline boot scripts.
    await page.route("**/assets/*.js", async (route) => {
      await scripts.promise;
      await route.fallback();
    });

    const control = page.getByRole("button", { name: buttonName });
    try {
      await page.goto(path, { waitUntil: "commit" });
      await expect(control).toBeVisible(ready);
      await expect(control).toBeEnabled(ready);
      await control.click(ready);
    } finally {
      scripts.resolve(undefined);
    }

    await expect(control).toHaveAttribute("aria-expanded", "true", ready);
  });
}
