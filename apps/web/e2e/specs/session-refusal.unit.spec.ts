import { expect } from "@playwright/test";

import { PAGE_MEMBER_CHANGED_CODE } from "@stll/api-contract/page-member";

import { E2E_API_ORIGIN } from "../helpers/api";
import { watchOwnSwitches } from "../helpers/repeated-session-refusal";
import { apiError, respond, staticBody } from "../helpers/route-mock";
import { test } from "../helpers/storm-watch-fixture";

test.use({ storageState: { cookies: [], origins: [] } });

const HOME = "/chat";
const READ = `${E2E_API_ORIGIN}/v1/dictation/models`;

test("a refused read no switch explains is named", async ({ page }) => {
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
  const switching = watchOwnSwitches(page, ["organization-first"]);
  await page.goto(HOME, { waitUntil: "domcontentloaded" });
  const refused = page.waitForResponse(READ);
  await page.evaluate(async (url) => {
    await fetch(url, { signal: AbortSignal.timeout(10_000) });
  }, READ);
  await refused;

  await expect(switching.checkRefusals(new Set())).rejects.toThrow(
    `GET ${READ}, names no organization the page leaves, counted after 0 of 0 started switches`,
  );
});
