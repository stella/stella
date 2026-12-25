import type { Page } from "@playwright/test";
import { randomUUID } from "node:crypto";

import { CORE_WORKFLOW } from "../core/workflows";
import { apiGet, apiPost } from "../helpers/api";
import { createUploadedDocumentRoute } from "../helpers/document";
import {
  globalSearchDialog,
  globalSearchOptions,
  openGlobalSearch,
} from "../helpers/global-search";
import { test } from "../helpers/own-organization-test";
import { expectUnknown, openBrowserOf } from "../helpers/people";
import type { ApiOk } from "../helpers/route-mock";
import { nameSignedInUser } from "../helpers/sign-in";
import { expect } from "../helpers/test";
import {
  PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS,
} from "../helpers/wait-budgets";
import { createTestWorkspace } from "../helpers/workspace";
import { watchColleague } from "./evidence";

const COLLEAGUE = "Radim Vrbenský";
// Both matters and both files answer one search, so a refusal is never
// mistaken for a search that finds nothing at all.
const SHARED_WORD = "Kestrel";
const OFFER = "Kestrel purchase offer.docx";
const RENT_REVIEW = "Kestrel rent review.docx";
const OFFER_TEXT = "Stella E2E test document.";
const RENT_REVIEW_TEXT = "E2E page fit document.";
const NOT_FOUND = "We could not find what you requested.";
// Search reads its own copy of names, which a job rebuilds every minute when
// the write itself did not.
const SEARCHABLE_TIMEOUT_MS = 90_000;

test(
  "a private matter is hidden from a colleague until they are added, and again once removed",
  { tag: CORE_WORKFLOW.permissionsTwoPeople },
  async ({ browser, browserErrors, colleague: member, page, request }) => {
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
    const documentReady = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS };
    await nameSignedInUser(member.api, COLLEAGUE);
    // A matter without a client starts as assigned only.
    const hidden = await createTestWorkspace(request, "Kestrel acquisition");
    const shared = await createTestWorkspace(request, "Kestrel lease", {
      memberUserIds: [member.userId],
    });
    const offer = await createUploadedDocumentRoute({
      fileName: OFFER,
      request,
      workspace: hidden,
    });
    await createUploadedDocumentRoute({
      fileName: RENT_REVIEW,
      fixture: "outlinedDocx",
      request,
      workspace: shared,
    });
    const offerField =
      new URLSearchParams(offer.path.split("?").at(1)).get("field") ?? "";
    expect(offerField).not.toBe("");

    const search = async (api = request) =>
      JSON.stringify(
        await apiPost<ApiOk<"v1/search", "post">>(api, "/search", {
          query: SHARED_WORD,
          workspaceIds: [],
          types: [],
          kinds: [],
          editedByUserIds: [],
          mimeTypes: [],
        }),
      );
    for (const name of [hidden.name, shared.name, OFFER, RENT_REVIEW]) {
      await expect
        .poll(async () => await search(), { timeout: SEARCHABLE_TIMEOUT_MS })
        .toContain(name);
    }

    const colleague = await openBrowserOf({
      api: member.api,
      browser,
      browserErrors,
    });
    const stopWatching = watchColleague(colleague.context);
    const theirs = colleague.page;
    try {
      const DROPPED = "their open pages drop the private matter";
      const expectNothingShown = async (message?: string) => {
        for (const name of [hidden.name, OFFER]) {
          await expect(theirs.getByText(name), message).toHaveCount(0);
        }
        expect(await theirs.title()).not.toContain(hidden.name);
      };
      const searchFor = async (from: Page) => {
        const input = await openGlobalSearch(from);
        await input.fill(SHARED_WORD);
        await expect(
          globalSearchOptions(from).filter({ hasText: RENT_REVIEW }),
        ).toBeVisible(ready);
      };

      const expectHidden = async () => {
        await theirs.goto("/workspaces", { waitUntil: "commit" });
        await expect(
          theirs.getByRole("main").getByText(shared.name).first(),
        ).toBeVisible(ready);
        await expectNothingShown();

        for (const link of [`/workspaces/${hidden.id}`, offer.path]) {
          await theirs.goto(link, { waitUntil: "commit" });
          await expect(
            theirs.getByRole("heading", { name: NOT_FOUND, exact: true }),
          ).toBeVisible(ready);
          await expectNothingShown();
        }

        await theirs.goto("/chat", { waitUntil: "commit" });
        const composer = theirs.getByRole("textbox", {
          name: /type your question/iu,
        });
        await expect(composer).toBeVisible(ready);
        await composer.click();
        await composer.pressSequentially(`@${SHARED_WORD}`);
        await expect(
          theirs.getByRole("menuitem").filter({ hasText: shared.name }).first(),
        ).toBeVisible(ready);
        await expectNothingShown();
        await theirs.goto("/workspaces", { waitUntil: "commit" });
        await searchFor(theirs);
        await expectNothingShown();

        const found = await search(member.api);
        expect(found).toContain(shared.name);
        expect(found).toContain(RENT_REVIEW);
        expect(found).not.toContain(hidden.name);
        expect(found).not.toContain(OFFER);
        await expectUnknown({
          api: member.api,
          hidden: {
            matter: hidden.id,
            file: offer.entityId,
            field: offerField,
          },
          missing: {
            matter: randomUUID(),
            file: randomUUID(),
            field: randomUUID(),
          },
          status: 404,
          calls: ({ matter, file, field }) => [
            { method: "GET", path: `/workspaces/${matter}` },
            { method: "GET", path: `/workspaces/${matter}/members` },
            { method: "GET", path: `/workspaces/${matter}/overview` },
            { method: "GET", path: `/entities/${matter}/entity/${file}` },
            {
              method: "GET",
              path: `/entities/${matter}/entity/${file}/versions`,
            },
            {
              method: "GET",
              path: `/files/${matter}/url/${field}?purpose=download`,
            },
            // The hidden file asked for through a matter they may open.
            { method: "GET", path: `/entities/${shared.id}/entity/${file}` },
            {
              method: "GET",
              path: `/files/${shared.id}/url/${field}?purpose=download`,
            },
            {
              method: "POST",
              path: `/chat/workspaces/${matter}/file-thread`,
              data: { entityId: file, fieldId: field },
            },
            // Nobody lets themselves in.
            {
              method: "PUT",
              path: `/workspaces/${matter}/members`,
              data: { userId: member.userId },
            },
          ],
        });
      };

      await expectHidden();

      // The owner adds the colleague while the colleague looks at their list.
      await theirs.goto("/workspaces", { waitUntil: "commit" });
      const theirList = theirs.getByRole("main");
      await expect(theirList.getByText(shared.name).first()).toBeVisible(ready);
      await page.goto(`/workspaces/${hidden.id}/${hidden.viewId}`, {
        waitUntil: "commit",
      });
      await page
        .getByRole("button", { name: "Matter info", exact: true })
        .click(ready);
      const memberRow = page
        .locator("section")
        .filter({
          has: page.getByRole("heading", { name: "Members", exact: true }),
        })
        .getByRole("listitem")
        .filter({ hasText: COLLEAGUE });
      await expect(memberRow).toHaveCount(0);
      await page
        .getByRole("button", { name: "Add to matter", exact: true })
        .click(ready);
      const addDialog = page.getByRole("dialog", { name: "Add to matter" });
      await addDialog
        .getByRole("combobox", { name: "Add to matter" })
        .fill(COLLEAGUE);
      await page
        .getByRole("option")
        .filter({ hasText: COLLEAGUE })
        .click(ready);
      await addDialog
        .getByRole("button", { name: "Add to matter", exact: true })
        .click(ready);
      await expect(addDialog).toBeHidden(ready);
      await expect(memberRow).toBeVisible(ready);
      const memberIds = async () => {
        const members = await apiGet<
          ApiOk<"v1/workspaces/:workspaceId/members", "get">
        >(request, `/workspaces/${hidden.id}/members`);
        return members.map(({ userId }) => userId);
      };
      expect(await memberIds()).toContain(member.userId);

      // Their open list shows the matter without a reload, and after one.
      await expect(theirList.getByText(hidden.name).first()).toBeVisible(ready);
      await theirs.reload({ waitUntil: "commit" });
      await expect(theirList.getByText(hidden.name).first()).toBeVisible(ready);
      expect(
        await apiGet<ApiOk<"v1/workspaces/:workspaceId", "get">>(
          member.api,
          `/workspaces/${hidden.id}`,
        ),
      ).toMatchObject({ id: hidden.id, name: hidden.name });

      const documentText = (hasText: string) =>
        theirs.locator(".layout-run-text", { hasText });
      for (const [fileName, text] of [
        [RENT_REVIEW, RENT_REVIEW_TEXT],
        [OFFER, OFFER_TEXT],
      ] as const) {
        await theirs.goto("/workspaces", { waitUntil: "commit" });
        await searchFor(theirs);
        await theirs
          .getByRole("option")
          .filter({ hasText: fileName })
          .click(ready);
        await expect(documentText(text).first()).toBeVisible(documentReady);
      }

      // Their second tab offers the files they opened, both by name.
      const secondTab = await colleague.openTab();
      await secondTab.goto("/workspaces", { waitUntil: "commit" });
      await openGlobalSearch(secondTab);
      const recentIn = (tab: Page, fileName: string) =>
        globalSearchDialog(tab).getByText(fileName);
      for (const fileName of [RENT_REVIEW, OFFER]) {
        await expect(recentIn(secondTab, fileName).first()).toBeVisible(ready);
      }

      // Removed while the document is open on their screen.
      await memberRow
        .getByRole("button", { name: "Remove member", exact: true })
        .click(ready);
      await page
        .getByRole("alertdialog", { name: "Remove member" })
        .getByRole("button", { name: "Remove member", exact: true })
        .click(ready);
      // The server stops answering at once, whatever their screen still does.
      await expect.poll(memberIds, ready).not.toContain(member.userId);
      const foundAfterRemoval = await search(member.api);
      expect(foundAfterRemoval).toContain(RENT_REVIEW);
      expect(foundAfterRemoval).not.toContain(hidden.name);
      expect(foundAfterRemoval).not.toContain(OFFER);
      await expect(theirs.getByText("Matter not found").first()).toBeVisible(
        ready,
      );
      await expect(theirs).toHaveURL(/\/workspaces\/?$/u, ready);
      await expect(documentText(OFFER_TEXT)).toHaveCount(0);
      // The file of the matter they keep is still open beside the list.
      await expect(documentText(RENT_REVIEW_TEXT).first()).toBeVisible(ready);
      await expect(theirList.getByText(shared.name).first()).toBeVisible(ready);
      await expect(theirs.getByText(hidden.name), DROPPED).toHaveCount(
        0,
        ready,
      );
      await expect(memberRow).toHaveCount(0, ready);
      const remaining = await memberIds();
      expect(remaining).toHaveLength(1);
      expect(remaining).not.toContain(member.userId);

      // The second tab drops the names without a reload.
      for (const name of [OFFER, hidden.name]) {
        await expect(secondTab.getByText(name), DROPPED).toHaveCount(0, ready);
      }
      await expect(recentIn(secondTab, RENT_REVIEW).first()).toBeVisible(ready);

      // The files they opened are offered again before they type anything.
      await openGlobalSearch(theirs);
      await expect(recentIn(theirs, RENT_REVIEW).first()).toBeVisible(ready);
      await expectNothingShown(DROPPED);

      await expectHidden();

      await page.reload({ waitUntil: "commit" });
      await page
        .getByRole("button", { name: "Matter info", exact: true })
        .click(ready);
      await expect(
        page.getByRole("button", { name: "Add to matter", exact: true }),
      ).toBeVisible(ready);
      await expect(memberRow).toHaveCount(0);
      expect(await memberIds()).toEqual(remaining);
    } finally {
      stopWatching();
      await colleague.close();
    }
  },
);
