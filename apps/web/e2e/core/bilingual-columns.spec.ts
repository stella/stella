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

const FILE_NAME = "Storage lease.docx";
const BILINGUAL_NAME = "Storage lease (Bilingual DE).docx";
const TITLE = "Storage lease";
const RENT = "The rent is due on the first day.";
// Nothing to translate, so it stands in the document once.
const AMOUNT = "12,500.00";
// The scripted translator puts the language in front of every text.
const translated = (text: string) => `[DE] ${text}`;

const occurrences = (text: string, part: string) => text.split(part).length - 1;

test(
  "two columns with the source and its translation arrive once after a lost reply",
  { tag: CORE_WORKFLOW.bilingualColumns },
  async ({ page, request }) => {
    const matter = await createTestWorkspace(request, "lease-columns");
    const original = await docxWithParagraphs([TITLE, RENT, AMOUNT]);
    const { entityId, fieldId } = await apiUploadDocx(
      request,
      matter.id,
      matter.filePropertyId,
      { name: FILE_NAME, mimeType: DOCX_MIME_TYPE, buffer: original },
    );
    await page.goto(
      `/workspaces/${matter.id}/${matter.viewId}/document?entity=${entityId}&field=${fieldId}`,
      { waitUntil: "domcontentloaded" },
    );
    // A column may wrap a sentence, so its first words stand for it.
    const line = (text: string) =>
      page.locator(".layout-run-text", {
        hasText: text.split(" ").slice(0, 3).join(" "),
      });
    await expect(line(RENT)).toBeVisible(ready);
    await page
      .getByRole("button", { exact: true, name: "Translate" })
      .click(ready);
    const dialog = page.getByRole("dialog", { name: "Translate document" });
    const columns = dialog.getByRole("radio", {
      name: "Bilingual columns · stella AI",
    });
    await columns.click(ready);
    await expect(columns).toBeChecked();
    await dialog
      .getByRole("combobox", { name: "Target language" })
      .fill("German", ready);
    await page
      .getByRole("option", { exact: true, name: "German" })
      .click(ready);

    // The API starts the translation, and its reply gets lost.
    const runs = `/workspaces/${matter.id}/document-translations/runs`;
    let replyLost = false;
    await page.route(
      ({ pathname }) => pathname.replace(/\/$/u, "") === `/v1${runs}`,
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
    const start = dialog.getByRole("button", {
      exact: true,
      name: "Translate",
    });
    await start.click(ready);
    await expect(
      page.getByRole("heading", { exact: true, name: "Translation failed" }),
    ).toBeVisible(ready);
    await expect(columns, "the choice stays for another try").toBeChecked();
    const answered = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === `/v1${runs}`,
      ready,
    );
    await start.click(ready);
    const response = await answered;
    expect(response.ok()).toBe(true);
    const started: ApiOk<
      "v1/workspaces/:workspaceId/document-translations/runs",
      "post"
    > = await response.json();
    if (started.type !== "started") {
      panic(`The translation did not start: ${started.type}`);
    }
    await expect
      .poll(
        async () => {
          const { run } = await apiGet<
            ApiOk<
              "v1/workspaces/:workspaceId/document-translations/runs/:runId",
              "get"
            >
          >(request, `${runs}/${started.runId}`);
          return run.outputEntityId;
        },
        { ...ready, message: "the two columns are finished" },
      )
      .not.toBeNull();

    await page.goto(`/workspaces/${matter.id}/${matter.viewId}`, {
      waitUntil: "domcontentloaded",
    });
    await openSavedView(page, "Files", ready);
    const row = (name: string) =>
      page
        .locator('[data-slot="workspace-shell-content"]')
        .getByTitle(name, { exact: true });
    await expect(row(FILE_NAME)).toBeVisible(ready);
    await expect(
      row(BILINGUAL_NAME),
      "the file is named after its two columns",
    ).toHaveCount(1, ready);
    // One click selects a file, two open it.
    await row(BILINGUAL_NAME).dblclick(ready);
    await expect(line(translated(RENT))).toBeVisible(ready);

    const { items } = await apiWrite(request, {
      method: "post",
      path: "v1/entities/:workspaceId/filesystem-tree",
      params: { workspaceId: matter.id },
      body: {},
    });
    const files = items.flatMap(({ entityId: id, fields }) =>
      fields.flatMap(({ content, id: field }) =>
        content.type === "file"
          ? [{ entityId: id, fieldId: field, name: content.fileName }]
          : [],
      ),
    );
    expect(
      files.map(({ name }) => name).toSorted(),
      "the repeated start makes no second file",
    ).toEqual([BILINGUAL_NAME, FILE_NAME].toSorted());
    const { versions } = await readDocumentHistory(
      request,
      `/entities/${matter.id}/entity/${entityId}`,
    );
    expect(versions.map(({ file }) => file?.fieldId)).toEqual([fieldId]);
    for (const file of files) {
      const bytes = await apiDownloadFileField(
        request,
        matter.id,
        file.fieldId,
      );
      if (file.entityId === entityId) {
        expect(bytes.equals(original), "the original is unchanged").toBe(true);
        continue;
      }
      const text = plainDocumentText(await readDocumentXml(bytes));
      for (const source of [TITLE, RENT]) {
        expect(occurrences(text, translated(source))).toBe(1);
        // Once on its own and once inside the scripted translation.
        expect(occurrences(text, source)).toBe(2);
        expect(
          text.indexOf(source),
          "the source stands before its translation",
        ).toBeLessThan(text.indexOf(translated(source)));
      }
      expect(occurrences(text, AMOUNT)).toBe(1);
    }
  },
);
