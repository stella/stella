import type { Page, Route } from "@playwright/test";
import { randomUUID } from "node:crypto";
import * as v from "valibot";

import cs from "../../src/i18n/langs/cs.json" with { type: "json" };
import en from "../../src/i18n/langs/en.json" with { type: "json" };
import { apiPut } from "../helpers/api";
import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };

const LANGUAGES = [
  { deleteOne: "Delete 1 contact", locale: "en", words: en },
  { deleteOne: "Smazat 1 kontakt", locale: "cs", words: cs },
] as const;
const SCHEMES = ["light", "dark"] as const;
const WINDOWS = [
  { name: "wide", size: { height: 800, width: 1280 } },
  { name: "narrow", size: { height: 800, width: 420 } },
] as const;

/** What the browser itself says of a write that `refuseWrites` cut off. */
const CUT_OFF = /Failed to load resource:.*net::ERR_FAILED/u;

/** Reads pass; the write gets no answer, once `until` is over. */
const refuseWrites = async (
  page: Page,
  path: string,
  until: Promise<unknown> = Promise.resolve(),
) => {
  await page.route(
    ({ pathname }) => pathname === path,
    async (route: Route) => {
      if (route.request().method() === "GET") {
        await route.fallback();
        return;
      }
      await until;
      await route.abort("failed");
    },
  );
};

for (const { deleteOne, locale, words } of LANGUAGES) {
  for (const colorScheme of SCHEMES) {
    test.describe(`${locale}, ${colorScheme}`, () => {
      test.use({ colorScheme, locale, viewport: WINDOWS[0].size });

      const pictures = async (
        page: Page,
        what: string,
        out: (file: string) => string,
      ) => {
        for (const { name, size } of WINDOWS) {
          await page.setViewportSize(size);
          await page.screenshot({
            path: out(`${what}-${locale}-${colorScheme}-${name}.png`),
          });
        }
      };

      test("pictures of a failure in a dialog", async ({
        browserErrors,
        page,
      }, testInfo) => {
        browserErrors.expectCaptured(CUT_OFF);
        await refuseWrites(page, "/v1/workspaces");
        await page.goto("/workspaces", { waitUntil: "domcontentloaded" });
        await page
          .getByRole("main")
          .getByRole("button", { exact: true, name: words.common.newMatter })
          .click(ready);
        const dialog = page.getByRole("dialog", {
          name: words.common.newMatter,
        });
        await dialog.getByRole("textbox").first().fill("Example matter");
        await dialog
          .getByRole("button", { name: words.workspaces.createNewWorkspace })
          .click();
        await expect(
          dialog.getByRole("alert").getByText(words.common.networkError),
        ).toHaveCount(1, ready);
        await pictures(page, "dialog", (file) => testInfo.outputPath(file));
      });

      test("pictures of a failure in a sheet", async ({
        browserErrors,
        page,
      }, testInfo) => {
        browserErrors.expectCaptured(CUT_OFF);
        await refuseWrites(page, "/v1/mcp/connectors");
        await page.goto("/knowledge/tools", { waitUntil: "domcontentloaded" });
        await page
          .getByRole("button", { exact: true, name: words.catalogue.addCustom })
          .click(ready);
        await page
          .getByRole("menuitem", { name: words.catalogue.addCustomMcp })
          .click();
        const sheet = page.getByRole("dialog", {
          name: words.knowledge.mcp.addServerCardTitle,
        });
        await sheet
          .getByRole("textbox", { name: words.knowledge.mcp.urlLabel })
          .fill("https://tools.example.com/mcp");
        await sheet
          .getByRole("button", { name: words.knowledge.mcp.addAndConnect })
          .click();
        await expect(
          sheet.getByRole("alert").getByText(words.common.networkError),
        ).toHaveCount(1, ready);
        await pictures(page, "sheet", (file) => testInfo.outputPath(file));
      });

      test("pictures of a failure in and behind a question", async ({
        browserErrors,
        page,
        request,
      }, testInfo) => {
        browserErrors.expectCaptured(CUT_OFF);
        const displayName = `Example contact ${randomUUID().slice(0, 8)}`;
        v.parse(
          v.object({ id: v.string() }),
          await apiPut(request, "/contacts", { displayName, type: "person" }),
        );
        await page.goto("/contacts", { waitUntil: "domcontentloaded" });
        await page.getByRole("searchbox").first().fill(displayName);
        await page
          .getByRole("row")
          .filter({ has: page.getByRole("link", { name: displayName }) })
          .getByRole("checkbox")
          .click(ready);
        await refuseWrites(page, "/v1/contacts");
        const opener = page.getByRole("button", { name: deleteOne });
        await opener.click(ready);
        const question = page.getByRole("alertdialog");
        const confirm = question.getByRole("button", {
          exact: true,
          name: words.common.delete,
        });
        await confirm.click();
        await expect(question.getByRole("alert")).toBeVisible(ready);
        await pictures(page, "question", (file) => testInfo.outputPath(file));

        // The same work, with its question closed and another dialog opened.
        await page.setViewportSize(WINDOWS[0].size);
        await page.unrouteAll();
        const opened = Promise.withResolvers<null>();
        await refuseWrites(page, "/v1/contacts", opened.promise);
        await confirm.click();
        await question
          .getByRole("button", { exact: true, name: words.common.cancel })
          .click();
        await expect(question).toBeHidden();
        await page.keyboard.press("ControlOrMeta+Shift+E");
        const dialog = page.getByRole("dialog", {
          name: words.common.newMatter,
        });
        await expect(dialog).toBeVisible();
        opened.resolve(null);
        await expect(page.locator('[data-slot="toast-title"]')).toBeVisible(
          ready,
        );
        await expect(dialog.getByRole("alert")).toHaveCount(0);
        await pictures(page, "notice", (file) => testInfo.outputPath(file));
      });
    });
  }
}
