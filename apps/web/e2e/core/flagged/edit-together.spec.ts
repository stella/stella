import type { Page } from "@playwright/test";
import { panic } from "better-result";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { apiDownloadFileField, apiUploadDocx } from "../../helpers/api";
import {
  plainDocumentText,
  readDocumentHistory,
  readDocumentXml,
} from "../../helpers/docx";
import { docxWithParagraphs } from "../../helpers/docx-fixture";
import {
  controlRoomTransport,
  expectCollaborativeDocumentReady,
  openCollaborativeDocument,
  readDocumentText,
  syncedStatus,
} from "../../helpers/folio-collaboration";
import { test } from "../../helpers/own-organization-test";
import { openBrowserOf } from "../../helpers/people";
import { expectSharepointOff } from "../../helpers/sharepoint-off";
import { expect } from "../../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS } from "../../helpers/wait-budgets";
import { createTestWorkspace } from "../../helpers/workspace";
import { CORE_WORKFLOW } from "../workflows";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS };

const DELIVERY = "Delivery is due in May.";
const OWNER_TEXT = " Payment is due in June.";
const COLLEAGUE_TEXT = " Storage costs are shared.";

/** How often each person's sentence is in the text. */
const sentences = (text: string) =>
  [OWNER_TEXT, COLLEAGUE_TEXT].map(
    (sentence) => text.split(sentence.trim()).length - 1,
  );

const typeAtEnd = async (page: Page, text: string) => {
  await page.locator(".layout-run-text", { hasText: DELIVERY }).click(ready);
  await page.keyboard.press("Control+End");
  await page.keyboard.insertText(text);
};

test(
  "two people write one document, one of them offline, and leave one version",
  { tag: CORE_WORKFLOW.editTogether },
  async ({ browser, browserErrors, colleague, page, request }) => {
    expectSharepointOff(browserErrors);
    const matter = await createTestWorkspace(request, "edit-together", {
      memberUserIds: [colleague.userId],
    });
    const original = await docxWithParagraphs(["Supply terms", DELIVERY]);
    const { entityId, fieldId } = await apiUploadDocx(
      request,
      matter.id,
      matter.filePropertyId,
      {
        name: "Supply terms.docx",
        mimeType: DOCX_MIME_TYPE,
        buffer: original,
      },
    );
    const history = async () =>
      (
        await readDocumentHistory(
          request,
          `/entities/${matter.id}/entity/${entityId}`,
        )
      ).versions.map(
        ({ file }) => file?.fieldId ?? panic("A version has no file"),
      );
    const stored = async (field: string) =>
      await apiDownloadFileField(request, matter.id, field);
    const leave = async (tab: Page) => {
      await tab.locator(`a[href="/workspaces/${matter.id}"]`).click(ready);
      await expect(tab).toHaveURL(
        ({ pathname }) => !pathname.endsWith("/document"),
        ready,
      );
    };

    const other = await openBrowserOf({
      api: colleague.api,
      browser,
      browserErrors,
    });
    try {
      const connection = await controlRoomTransport(other.page);
      const document = {
        entityId,
        expectedText: DELIVERY,
        fieldId,
        viewId: matter.viewId,
        workspaceId: matter.id,
      };
      await openCollaborativeDocument({ ...document, page });
      await openCollaborativeDocument({ ...document, page: other.page });

      await connection.disconnect();
      try {
        await expect(
          other.page
            .getByRole("status")
            .filter({ hasText: "Reconnecting" })
            .first(),
        ).toBeVisible(ready);
        await typeAtEnd(other.page, COLLEAGUE_TEXT);
        await typeAtEnd(page, OWNER_TEXT);
        await expect
          .poll(async () => sentences(await readDocumentText(page)), ready)
          .toEqual([1, 0]);
        await expect
          .poll(
            async () => sentences(await readDocumentText(other.page)),
            ready,
          )
          .toEqual([0, 1]);
      } finally {
        connection.reconnect();
      }
      for (const tab of [page, other.page]) {
        await expect
          .poll(async () => sentences(await readDocumentText(tab)), {
            ...ready,
            message: "both people see both sentences once",
          })
          .toEqual([1, 1]);
        await expect(syncedStatus(tab)).toBeVisible(ready);
      }

      await leave(page);
      await expect
        .poll(async () => (await history()).length, {
          ...ready,
          message: "leaving saves a version",
        })
        .toBe(2);
      // The colleague stays in the document while it moves to the new version.
      await expectCollaborativeDocumentReady({
        expectedText: COLLEAGUE_TEXT.trim(),
        page: other.page,
      });
      await leave(other.page);
    } finally {
      await other.close();
    }

    const [newest = panic("The document has no version")] = await history();
    await page.goto(
      `/workspaces/${matter.id}/${matter.viewId}/document?entity=${entityId}&field=${newest}`,
      { waitUntil: "domcontentloaded" },
    );
    await expect
      .poll(async () => sentences(await readDocumentText(page)), ready)
      .toEqual([1, 1]);

    const versions = await history();
    expect(versions, "both people together leave one new version").toEqual([
      newest,
      fieldId,
    ]);
    const text = plainDocumentText(await readDocumentXml(await stored(newest)));
    expect(sentences(text), "the saved version holds both texts").toEqual([
      1, 1,
    ]);
    expect(
      text.replace(OWNER_TEXT, "").replace(COLLEAGUE_TEXT, ""),
      "nothing else changed",
    ).toBe(plainDocumentText(await readDocumentXml(original)));
    expect((await stored(fieldId)).equals(original)).toBe(true);
  },
);
