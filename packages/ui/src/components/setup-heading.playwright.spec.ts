import { expect, test } from "@playwright/test";

import { findBrokenClauses } from "../testing/setup-screen";
import type { FixtureTitle } from "./fixtures/setup-heading.fixture";

// Every title of the apps' setup, in every language, on the narrowest phone:
// a line never ends inside a clause that would have fitted on one.

const NARROWEST_PHONE = { height: 640, width: 320 };

test("a setup title breaks where its sentence does, in every language", async ({
  page,
  request,
}) => {
  const response = await request.get("/setup-titles.json");
  const allTitles: FixtureTitle[] = await response.json();
  expect(allTitles).not.toHaveLength(0);
  await page.setViewportSize(NARROWEST_PHONE);
  await page.goto("/src/components/fixtures/setup-heading.fixture.html");
  await page.waitForFunction(() => "showSetupTitles" in window);
  await page.evaluate((titles) => {
    window.showSetupTitles(titles);
  }, allTitles);

  const headings = page.locator("h1");
  await expect(headings).toHaveCount(allTitles.length);
  for (const [index, { lang, title }] of allTitles.entries()) {
    const heading = headings.nth(index);
    // One text to a screen reader, whatever its lines.
    await expect(heading).toHaveText(title);
    expect
      .soft(await findBrokenClauses(heading), `${lang}: ${title}`)
      .toEqual([]);
  }
});

test("a clause wider than the line wraps inside itself, and a title without one is balanced", async ({
  page,
}) => {
  await page.setViewportSize(NARROWEST_PHONE);
  await page.goto("/src/components/fixtures/setup-heading.fixture.html");
  await page.waitForFunction(() => "showSetupTitles" in window);
  await page.evaluate(
    (titles) => {
      window.showSetupTitles(titles);
    },
    [
      {
        lang: "en",
        title: "Every matter your firm has ever worked on, at hand",
      },
      { lang: "en", title: "Where is your speech turned into text?" },
    ],
  );
  const [wide, balanced] = [
    page.locator("h1").nth(0),
    page.locator("h1").nth(1),
  ];
  expect(
    await wide.evaluate(
      (heading) => heading.scrollWidth <= heading.clientWidth,
    ),
  ).toBe(true);
  expect(await findBrokenClauses(wide)).toEqual([]);
  await expect(balanced.locator("span")).toHaveCSS(
    "text-wrap-style",
    "balance",
  );
});
