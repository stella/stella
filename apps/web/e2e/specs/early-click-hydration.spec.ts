import { waitForHydratedPage } from "../helpers/decision-reader";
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
    name: "public tools filter button",
    path: "/knowledge/tools/catalogue",
    buttonName: /^Jurisdiction$/u,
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

test("early click on a non-disclosure button is not replayed after hydration", async ({
  page,
}) => {
  const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
  const scripts = Promise.withResolvers<undefined>();

  await page.route("**/assets/*.js", async (route) => {
    await scripts.promise;
    await route.fallback();
  });

  const nonDisclosure = page.getByRole("button", {
    name: "Clear filters",
    exact: true,
  });
  try {
    await page.goto("/law/cases?country=cze&from=2020-01-01", {
      waitUntil: "commit",
    });
    await expect(nonDisclosure).toBeVisible(ready);
    await expect(nonDisclosure).toBeEnabled(ready);
    await nonDisclosure.click(ready);
  } finally {
    scripts.resolve(undefined);
  }

  // Wait for hydration to settle by confirming an interactive control responds.
  const filters = page.getByRole("button", { name: /^Filters/u });
  await filters.click(ready);
  await expect(filters).toHaveAttribute("aria-expanded", "true", ready);
  expect(new URL(page.url()).searchParams.get("from")).toBe("2020-01-01");
});

test("clicking a disclosure control after hydration runs only once", async ({
  page,
}) => {
  const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
  await page.goto("/law/cases?country=cze", { waitUntil: "commit" });
  const filters = page.getByRole("button", { name: /^Filters/u });
  await expect(filters).toBeVisible(ready);
  await waitForHydratedPage(page);
  await filters.click(ready);
  await expect(filters).toHaveAttribute("aria-expanded", "true", ready);
});
