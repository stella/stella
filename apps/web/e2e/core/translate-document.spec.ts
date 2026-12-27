import { panic } from "better-result";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import {
  apiDownloadFileField,
  apiGet,
  apiUploadDocx,
  apiWrite,
} from "../helpers/api";
import {
  plainDocumentText,
  readDocumentHistory,
  readDocumentXml,
} from "../helpers/docx";
import { docxWithParagraphs } from "../helpers/docx-fixture";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { openSavedView } from "../helpers/saved-views";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace } from "../helpers/workspace";
import { CORE_WORKFLOW } from "./workflows";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS };

const FILE_NAME = "Office lease.docx";
const TRANSLATED_NAME = "Office lease (DE).docx";
const RENT = "The rent is due on the first day.";
const PARAGRAPHS = ["Office lease", RENT];
// The scripted translator puts the language in front of every text.
const TRANSLATED = PARAGRAPHS.map((text) => `[DE] ${text}`);

const textOf = async (docx: Buffer) =>
  plainDocumentText(await readDocumentXml(docx));

test(
  "a translation finishes as a new file after its page was left",
  { tag: CORE_WORKFLOW.translateDocument },
  async ({ page, request }) => {
    const matter = await createTestWorkspace(request, "lease-translation");
    const original = await docxWithParagraphs(PARAGRAPHS);
    const { entityId, fieldId } = await apiUploadDocx(
      request,
      matter.id,
      matter.filePropertyId,
      { name: FILE_NAME, mimeType: DOCX_MIME_TYPE, buffer: original },
    );
    const files = async () => {
      const { items } = await apiWrite(request, {
        method: "post",
        path: "v1/entities/:workspaceId/filesystem-tree",
        params: { workspaceId: matter.id },
        body: {},
      });
      return items.flatMap(({ entityId: id, fields }) =>
        fields.flatMap(({ content, id: field }) =>
          content.type === "file"
            ? [{ entityId: id, fieldId: field, name: content.fileName }]
            : [],
        ),
      );
    };

    await page.goto(
      `/workspaces/${matter.id}/${matter.viewId}/document?entity=${entityId}&field=${fieldId}`,
      { waitUntil: "domcontentloaded" },
    );
    // A narrow page may wrap a sentence, so its first words stand for it.
    const line = (text: string) =>
      page.locator(".layout-run-text", {
        hasText: text.split(" ").slice(0, 3).join(" "),
      });
    await expect(line(RENT)).toBeVisible(ready);
    await page
      .getByRole("button", { exact: true, name: "Document actions" })
      .click(ready);
    await page
      .getByRole("menuitem", { exact: true, name: "Translate" })
      .click(ready);
    const dialog = page.getByRole("dialog", { name: "Translate document" });
    await expect(
      dialog.getByRole("radio", { name: "Translated document · stella AI" }),
    ).toBeChecked(ready);
    await dialog
      .getByRole("combobox", { name: "Target language" })
      .fill("German", ready);
    await page
      .getByRole("option", { exact: true, name: "German" })
      .click(ready);
    const runs = `/workspaces/${matter.id}/document-translations/runs`;
    const answered = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === `/v1${runs}`,
      ready,
    );
    await dialog
      .getByRole("button", { exact: true, name: "Translate" })
      .click(ready);
    const response = await answered;
    expect(response.ok()).toBe(true);
    const started: ApiOk<
      "v1/workspaces/:workspaceId/document-translations/runs",
      "post"
    > = await response.json();
    if (started.type !== "started") {
      panic(`The translation did not start: ${started.type}`);
    }
    await expect(dialog.getByRole("status")).toContainText(
      "Translating…",
      ready,
    );
    const { run } = await apiGet<
      ApiOk<
        "v1/workspaces/:workspaceId/document-translations/runs/:runId",
        "get"
      >
    >(request, `${runs}/${started.runId}`);
    expect(run.outputEntityId, "the translation still runs").toBeNull();

    // The page is left while the translation still runs.
    await page.goto(`/workspaces/${matter.id}/${matter.viewId}`, {
      waitUntil: "domcontentloaded",
    });
    await openSavedView(page, "Files", ready);
    const row = (name: string) =>
      page
        .locator('[data-slot="workspace-shell-content"]')
        .getByTitle(name, { exact: true });
    await expect(
      row(TRANSLATED_NAME),
      "the translation arrives without anybody waiting for it",
    ).toBeVisible(ready);

    await page.reload({ waitUntil: "domcontentloaded" });
    await openSavedView(page, "Files", ready);
    await expect(row(FILE_NAME)).toBeVisible(ready);
    // One click selects a file, two open it.
    await row(TRANSLATED_NAME).dblclick(ready);
    for (const text of TRANSLATED) {
      await expect(
        line(text),
        "the new file shows the translation",
      ).toBeVisible(ready);
    }

    const stored = await files();
    expect(stored.map(({ name }) => name).toSorted()).toEqual(
      [FILE_NAME, TRANSLATED_NAME].toSorted(),
    );
    const { versions } = await readDocumentHistory(
      request,
      `/entities/${matter.id}/entity/${entityId}`,
    );
    expect(versions.map(({ file }) => file?.fieldId)).toEqual([fieldId]);
    for (const file of stored) {
      const bytes = await apiDownloadFileField(
        request,
        matter.id,
        file.fieldId,
      );
      if (file.entityId === entityId) {
        expect(bytes.equals(original), "the original is unchanged").toBe(true);
      } else {
        expect(await textOf(bytes)).toBe(
          await textOf(await docxWithParagraphs(TRANSLATED)),
        );
      }
    }
  },
);
