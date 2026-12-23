import { panic } from "better-result";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { ZipArchive } from "@stll/docx-core/zip";

import {
  apiDownloadFileField,
  apiGet,
  apiPost,
  apiPut,
  apiUploadTemplate,
} from "../helpers/api";
import { plainDocumentText, readDocumentXml } from "../helpers/docx";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace } from "../helpers/workspace";
import { CORE_WORKFLOW } from "./workflows";

const CLAUSE_TITLE = "Confidentiality Undertaking";
const ORIGINAL_TEXT =
  "Each party keeps disclosed information confidential for three years.";
const COLLEAGUE_TEXT =
  "Each party keeps disclosed information confidential for four years.";
const UPDATED_TEXT =
  "Each party keeps disclosed information confidential for five years.";
const TEMPLATE_NAME = "Supply Framework Agreement";

const buildClauseTemplateBuffer = async () => {
  const base = await readFile(
    path.resolve(import.meta.dirname, "../fixtures/simple.docx"),
  );
  const zip = await ZipArchive.read(base);
  const xml = await zip.entry("word/document.xml")?.text();
  if (xml === undefined) {
    return panic("Fixture DOCX is missing word/document.xml");
  }
  const updated = xml.replace(
    "Stella E2E test document.",
    '{{ clause("Confidentiality") }}',
  );
  if (updated === xml) {
    return panic("Fixture DOCX did not contain expected placeholder text");
  }
  zip.set("word/document.xml", updated);
  return Buffer.from(await zip.generate({ compression: "store" }));
};

test(
  "updating a linked clause after a second editor conflict updates the template and future fills only",
  { tag: CORE_WORKFLOW.clauseToTemplate },
  async ({ colleague, page, request }) => {
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
    const matter = await createTestWorkspace(request, "northwind-clauses");

    const clause = await apiPut<ApiOk<"v1/clauses", "put">>(
      request,
      "/clauses",
      {
        title: CLAUSE_TITLE,
        body: [{ text: ORIGINAL_TEXT }],
      },
    );

    const template = await apiUploadTemplate(request, {
      name: TEMPLATE_NAME,
      file: {
        name: "supply-framework.docx",
        mimeType: DOCX_MIME_TYPE,
        buffer: await buildClauseTemplateBuffer(),
      },
    });
    await apiPut(request, `/templates/${template.id}/clauses`, {
      clauseId: clause.id,
      slotName: "Confidentiality",
    });

    const beforeFill = await apiPost<
      ApiOk<"v1/templates/:templateId/fill-to/:workspaceId", "post">
    >(request, `/templates/${template.id}/fill-to/${matter.id}`, {
      values: {},
      name: "Agreement Before Sync.docx",
    });

    await page.goto("/knowledge/clauses", { waitUntil: "commit" });
    await page.getByRole("button", { name: CLAUSE_TITLE }).first().click(ready);

    const editor = page.locator('[contenteditable="true"]').first();
    await expect(editor).toBeVisible(ready);
    await expect(editor).toContainText(ORIGINAL_TEXT, ready);

    // Edit locally, then a second editor saves a competing revision.
    await editor.click(ready);
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type(UPDATED_TEXT);

    await apiPost(colleague.api, `/clauses/${clause.id}`, {
      body: [{ text: COLLEAGUE_TEXT }],
      snapshotVersion: true,
    });

    await expect(
      page
        .getByRole("alert")
        .filter({ hasText: "This clause changed elsewhere" }),
    ).toBeVisible(ready);
    await page
      .getByRole("button", { name: "Keep my text", exact: true })
      .click(ready);
    await expect(page.getByText("This clause changed elsewhere")).toHaveCount(
      0,
      ready,
    );

    const saveVersion = page.getByRole("button", {
      name: "Save as new version",
      exact: true,
    });
    await expect(saveVersion).toBeEnabled(ready);
    await saveVersion.click(ready);

    await expect
      .poll(async () => {
        const stored = await apiGet<ApiOk<"v1/clauses/:clauseId", "get">>(
          request,
          `/clauses/${clause.id}`,
        );
        return stored.body.map(({ text }) => text).join(" ");
      }, ready)
      .toContain(UPDATED_TEXT);

    await page.goto(`/knowledge/templates?template=${template.id}`, {
      waitUntil: "commit",
    });
    const driftTrigger = page.getByRole("button", { name: /1 needs update/u });
    await expect(driftTrigger).toBeVisible(ready);
    await driftTrigger.click(ready);
    await page
      .getByRole("button", { name: "Sync all outdated", exact: true })
      .click(ready);
    await expect(driftTrigger).toBeHidden(ready);

    await page.reload({ waitUntil: "commit" });
    await expect(
      page.getByTestId("folio-editor").locator("[data-page-number]").first(),
    ).toBeVisible(ready);
    await expect(driftTrigger).toHaveCount(0);
    const { links } = await apiGet<
      ApiOk<"v1/templates/:templateId/clauses", "get">
    >(request, `/templates/${template.id}/clauses`);
    expect(
      links.every(({ isOutdated }) => !isOutdated),
      "synced template links must no longer be outdated",
    ).toBe(true);

    const afterFill = await apiPost<
      ApiOk<"v1/templates/:templateId/fill-to/:workspaceId", "post">
    >(request, `/templates/${template.id}/fill-to/${matter.id}`, {
      values: {},
      name: "Agreement After Sync.docx",
    });

    const newBytes = await apiDownloadFileField(
      request,
      matter.id,
      afterFill.fieldId,
    );
    const oldBytes = await apiDownloadFileField(
      request,
      matter.id,
      beforeFill.fieldId,
    );
    expect(plainDocumentText(await readDocumentXml(newBytes))).toContain(
      UPDATED_TEXT,
    );
    expect(plainDocumentText(await readDocumentXml(oldBytes))).toContain(
      ORIGINAL_TEXT,
    );
  },
);
