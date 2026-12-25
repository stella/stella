import type { APIRequestContext, Page } from "@playwright/test";

import { CORE_WORKFLOW } from "../core/workflows";
import { apiGet } from "../helpers/api";
import { closeNotice } from "../helpers/notice";
import { test } from "../helpers/own-organization-test";
import { openBrowserOf } from "../helpers/people";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { watchColleague } from "./evidence";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
// The company the stack's stand-in register holds
// (apps/api/src/dev/stand-in-company-registry.ts).
const COMPANY = { id: "99000016", name: "Lomnická servisní a.s." };
const COMPANY_PAGE = `/knowledge/company-formats/ares/${COMPANY.id}`;
const SHARED = {
  name: "Contract heading",
  format: "[company name], IČO [registry number]",
  text: `${COMPANY.name}, IČO ${COMPANY.id}`,
};
const OWN = {
  name: "Short form",
  format: "[company name] ([registry number])",
  text: `${COMPANY.name} (${COMPANY.id})`,
};

const readFormats = async (api: APIRequestContext) => {
  const { items, defaultFormat, userDefaultFormat } = await apiGet<
    ApiOk<"v1/templates/lookup-formats", "get">
  >(api, "/templates/lookup-formats?registry=ares");
  return {
    names: new Set(items.map(({ name }) => name)),
    count: items.length,
    shared: defaultFormat?.format ?? null,
    own: userDefaultFormat?.format ?? null,
  };
};

const companyPage = (page: Page) => {
  const button = (name: string) =>
    page.getByRole("button", { name, exact: true });
  const picker = page.getByRole("combobox", {
    name: "Saved output formats",
    exact: true,
  });
  return {
    button,
    picker,
    text: ({ text }: typeof SHARED) => page.getByText(text, { exact: true }),
    open: async () => await page.goto(COMPANY_PAGE, { waitUntil: "commit" }),
    write: async ({ name, format, text }: typeof SHARED) => {
      await page
        .getByRole("textbox", { name: "Format template", exact: true })
        .fill(format, ready);
      await expect(page.getByText(text, { exact: true })).toBeVisible(ready);
      await page
        .getByRole("textbox", { name: "Format name", exact: true })
        .fill(name, ready);
      await button("Save").click(ready);
    },
  };
};

test(
  "a company text saved once becomes the default of the organization, and a colleague's own default changes theirs alone",
  { tag: CORE_WORKFLOW.companyText },
  async ({ browser, browserErrors, colleague, page, request }) => {
    const mine = companyPage(page);
    let replyLost = false;
    await page.route(
      ({ pathname }) =>
        pathname.replace(/\/$/u, "") === "/v1/templates/lookup-formats",
      async (route) => {
        if (replyLost || route.request().method() !== "POST") {
          await route.fallback();
          return;
        }
        replyLost = true;
        const saved = await route.fetch(ready);
        expect(saved.ok()).toBe(true);
        await route.abort("connectionreset");
      },
    );
    await mine.open();
    await mine.write(SHARED);
    await closeNotice(
      page,
      page.getByRole("heading", {
        name: "Failed to save template",
        exact: true,
      }),
      ready,
    );
    await mine.button("Save").click(ready);
    await expect(mine.picker).toContainText(SHARED.name, ready);
    expect(await readFormats(request)).toEqual({
      names: new Set([SHARED.name]),
      count: 1,
      shared: null,
      own: null,
    });
    await mine.button("Set as default").click(ready);
    await expect(
      mine.button("Default format"),
      "the text is now the organization's default",
    ).toBeVisible(ready);

    const theirBrowser = await openBrowserOf({
      api: colleague.api,
      browser,
      browserErrors,
    });
    const stopWatching = watchColleague(theirBrowser.context);
    try {
      const theirs = companyPage(theirBrowser.page);
      await theirs.open();
      await expect(
        theirs.text(SHARED),
        "the colleague starts from the organization's text",
      ).toBeVisible(ready);
      await theirs.write(OWN);
      await expect(theirs.picker).toContainText(OWN.name, ready);
      await theirs.button("Use as my default").click(ready);
      await expect(theirs.button("My default")).toBeVisible(ready);
      await theirs.open();
      await expect(
        theirs.text(OWN),
        "the colleague's own default opens for them",
      ).toBeVisible(ready);
      expect(await readFormats(colleague.api)).toEqual({
        names: new Set([SHARED.name, OWN.name]),
        count: 2,
        shared: SHARED.format,
        own: OWN.format,
      });

      await mine.open();
      await expect(
        mine.text(SHARED),
        "the organization's default stays for everyone else",
      ).toBeVisible(ready);
      await expect(mine.text(OWN)).toHaveCount(0);
      expect(await readFormats(request)).toMatchObject({
        shared: SHARED.format,
        own: null,
      });

      await theirs.picker.click(ready);
      await theirBrowser.page
        .getByRole("option", { name: "Basic format", exact: true })
        .click(ready);
      await theirs.button("Clear my default").click(ready);
      await expect
        .poll(async () => (await readFormats(colleague.api)).own, ready)
        .toBeNull();
      await theirs.open();
      await expect(
        theirs.text(SHARED),
        "without a default of their own the organization's applies again",
      ).toBeVisible(ready);
      await expect(theirs.picker).toContainText(SHARED.name);

      await mine.open();
      await expect(
        mine.text(SHARED),
        "the organization's default is untouched by the colleague's choice",
      ).toBeVisible(ready);
      expect(await readFormats(colleague.api)).toEqual({
        names: new Set([SHARED.name, OWN.name]),
        count: 2,
        shared: SHARED.format,
        own: null,
      });
    } finally {
      stopWatching();
      await theirBrowser.close();
    }
  },
);
