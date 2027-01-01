import { expect } from "@playwright/test";
import type { Page } from "@playwright/test";

import { PAGE_MEMBER_CHANGED_CODE } from "@stll/api-contract/page-member";

import { E2E_API_ORIGIN } from "../helpers/api";
import { watchOwnSwitches } from "../helpers/repeated-session-refusal";
import { apiError, respond, staticBody } from "../helpers/route-mock";
import { test } from "../helpers/storm-watch-fixture";

test.use({ storageState: { cookies: [], origins: [] } });

const HOME = "/chat";
const READ = `${E2E_API_ORIGIN}/v1/dictation/models`;
const SWITCH = `${E2E_API_ORIGIN}/api/auth/organization/set-active`;

/** The page at home; the server refuses its read for the page's organization. */
const openHome = async (page: Page) => {
  await page.route(`**${HOME}`, async (route) => {
    await respond(
      route,
      staticBody({ contentType: "text/html", body: "<title>Chat</title>" }),
    );
  });
  await page.route(READ, async (route) => {
    await respond(
      route,
      apiError(412, {
        code: PAGE_MEMBER_CHANGED_CODE,
        message: "The page has changed",
      }),
    );
  });
  await page.route(SWITCH, async (route) => {
    await respond(
      route,
      staticBody({ contentType: "text/plain", body: "switched" }),
    );
  });
  const switching = watchOwnSwitches(page, ["organization-first"]);
  await page.goto(HOME, { waitUntil: "domcontentloaded" });
  return switching;
};

const send = async (page: Page, url: string, method = "GET") => {
  const answered = page.waitForResponse(url);
  await page.evaluate(
    async (request) => {
      await fetch(request.url, {
        method: request.method,
        signal: AbortSignal.timeout(10_000),
      });
    },
    { url, method },
  );
  await answered;
};

test("a read of the page that switches is explained until its next document is there", async ({
  page,
}) => {
  const switching = await openHome(page);
  await send(page, SWITCH, "POST");
  // The app shows the next address before it loads the document again.
  await page.evaluate((home) => {
    window.history.replaceState(null, "", home);
  }, HOME);
  await send(page, READ);
  expect(switching.unexpected).toEqual([]);

  await page.reload({ waitUntil: "domcontentloaded" });
  await send(page, READ);
  expect(switching.unexpected).toEqual([
    expect.stringContaining("counted after 1 of 1 started switches"),
  ]);
});

test("a refused read no switch explains is named", async ({ page }) => {
  const switching = await openHome(page);
  await send(page, READ);

  await expect(switching.checkRefusals(new Set())).rejects.toThrow(
    `GET ${READ}, names no organization the page leaves, counted after 0 of 0 started switches`,
  );
});
