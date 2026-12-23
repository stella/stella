import { expect, test } from "@playwright/test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { findBrokenClauses } from "../testing/setup-screen";
import type { FixtureTitle } from "./fixtures/setup-heading.fixture";

// Every title of the apps' setup, in every language, on the narrowest phone:
// a line never ends inside a clause that would have fitted on one.

const NARROWEST_PHONE = { height: 640, width: 320 };

/** Where each app keeps the texts of its setup. */
const SETUP_TEXTS = [
  {
    file: (lang: string) => `apps/web/src/i18n/namespaces/${lang}/auth.json`,
    group: "onboarding",
  },
  {
    file: (lang: string) => `apps/desktop/src/i18n/langs/${lang}.json`,
    group: "onboarding",
  },
  {
    file: (lang: string) => `apps/mobile/src/i18n/langs/${lang}.json`,
    group: "signIn",
  },
] as const;

const REPO_ROOT = path.resolve(import.meta.dirname, "../../../..");

const TITLE_KEY = /^title|Title$/u;

/** The texts under a node whose key names a title. */
const titlesIn = (node: unknown): string[] =>
  typeof node === "object" && node !== null
    ? Object.entries(node).flatMap(([key, value]) =>
        typeof value === "string" && TITLE_KEY.test(key)
          ? [value]
          : titlesIn(value),
      )
    : [];

const LANGUAGES = readdirSync(
  path.join(REPO_ROOT, "apps/web/src/i18n/namespaces"),
);

const TITLES: FixtureTitle[] = LANGUAGES.flatMap((lang) =>
  SETUP_TEXTS.flatMap(({ file, group }) => {
    const texts: Record<string, unknown> = JSON.parse(
      readFileSync(path.join(REPO_ROOT, file(lang)), "utf-8"),
    );
    return titlesIn(texts[group]);
  }).map((title) => ({ lang, title })),
);

test("a setup title breaks where its sentence does, in every language", async ({
  page,
}) => {
  await page.setViewportSize(NARROWEST_PHONE);
  await page.goto("/src/components/fixtures/setup-heading.fixture.html");
  await page.waitForFunction(() => "showSetupTitles" in window);
  await page.evaluate((titles) => {
    window.showSetupTitles(titles);
  }, TITLES);

  const headings = page.locator("h1");
  await expect(headings).toHaveCount(TITLES.length);
  for (const [index, { lang, title }] of TITLES.entries()) {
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
