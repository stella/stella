import { panic } from "better-result";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { ZipArchive } from "@stll/docx-core/zip";

import {
  apiDownloadFileField,
  apiPost,
  apiUploadDocx,
  apiUploadTemplate,
  apiWrite,
} from "../helpers/api";
import { createBilledClient } from "../helpers/billing";
import {
  findFileFieldForProperty,
  plainDocumentText,
  readDocumentXml,
  readEntity,
} from "../helpers/docx";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { openSavedView } from "../helpers/saved-views";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace } from "../helpers/workspace";
import { CORE_WORKFLOW } from "./workflows";

type FilesystemTree = ApiOk<"v1/entities/:workspaceId/filesystem-tree", "post">;

const TEMPLATE_NAME = "Engagement Letter";
const GOVERNING_LAW = "Czech Republic";

const buildTemplateBuffer = async (paragraph: string) => {
  const base = await readFile(
    path.resolve(import.meta.dirname, "../fixtures/simple.docx"),
  );
  const zip = await ZipArchive.read(base);
  const xml = await zip.entry("word/document.xml")?.text();
  if (xml === undefined) {
    return panic("Fixture DOCX is missing word/document.xml");
  }
  const updated = xml.replace("Stella E2E test document.", () => paragraph);
  if (updated === xml) {
    return panic("Fixture DOCX did not contain expected placeholder text");
  }
  zip.set("word/document.xml", updated);
  return Buffer.from(await zip.generate({ compression: "store" }));
};

test(
  "filling a template from a matter contact refuses a missing required field and saves a clean DOCX",
  { tag: CORE_WORKFLOW.templateFill },
  async ({ page, request }) => {
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
    const client = await createBilledClient(request);
    const matter = await createTestWorkspace(request, "northwind-retainer");
    await apiWrite(request, {
      method: "post",
      path: "v1/workspaces/:workspaceId",
      params: { workspaceId: matter.id },
      body: { clientId: client.id },
    });

    const existing = await apiUploadDocx(
      request,
      matter.id,
      matter.filePropertyId,
      {
        name: "Intake Notes.docx",
        mimeType: DOCX_MIME_TYPE,
        buffer: await readFile(
          path.resolve(import.meta.dirname, "../fixtures/simple.docx"),
        ),
      },
    );

    const templateBuffer = await buildTemplateBuffer(
      'Client: {{ clientName | contact("displayName") }}. Governing law: {{ governingLaw | required | label("Governing law") }}.',
    );
    await apiUploadTemplate(request, {
      name: TEMPLATE_NAME,
      file: {
        name: "engagement-letter.docx",
        mimeType: DOCX_MIME_TYPE,
        buffer: templateBuffer,
      },
    });

    await page.goto(`/workspaces/${matter.id}/${matter.viewId}`, {
      waitUntil: "commit",
    });
    await openSavedView(page, "Files", ready);

    await page
      .locator("main")
      .getByRole("button", { name: "Add", exact: true })
      .first()
      .click(ready);
    await page
      .getByRole("menuitem", {
        name: "New DOCX document from template",
        exact: true,
      })
      .click(ready);

    const pickerDialog = page.getByRole("dialog", {
      name: "New DOCX document from template",
    });
    await expect(pickerDialog).toBeVisible(ready);
    await pickerDialog
      .getByRole("button", { name: TEMPLATE_NAME })
      .first()
      .click(ready);

    const fillDialog = page.getByRole("dialog", { name: TEMPLATE_NAME });
    await expect(fillDialog).toBeVisible(ready);
    const governingLawInput = fillDialog.getByRole("textbox", {
      name: /Governing law/u,
    });
    await expect(governingLawInput).toBeVisible(ready);

    // Refused field: leaving the required field empty blocks submission and
    // creates no document in the matter.
    const createButton = fillDialog.getByRole("button", {
      name: "Create document",
      exact: true,
    });
    await createButton.click(ready);
    await expect(governingLawInput).toHaveAttribute("aria-invalid", "true");
    expect(
      (
        await apiPost<FilesystemTree>(
          request,
          `/entities/${matter.id}/filesystem-tree`,
          {},
        )
      ).items,
    ).toHaveLength(1);

    // Retry with the required value filled.
    await governingLawInput.fill(GOVERNING_LAW);
    await createButton.click(ready);
    await expect(fillDialog).toBeHidden(ready);
    await expect(
      page.getByRole("dialog", { name: "Please fix the highlighted errors" }),
    ).toBeHidden(ready);

    const tree = await apiPost<FilesystemTree>(
      request,
      `/entities/${matter.id}/filesystem-tree`,
      {},
    );
    expect(tree.items).toHaveLength(2);
    const created =
      tree.items.find(({ entityId }) => entityId !== existing.entityId) ??
      panic("Filled template document is missing");

    const entity = await readEntity(request, matter.id, created.entityId);
    const fileField =
      findFileFieldForProperty(entity, matter.filePropertyId) ??
      panic("Filled template document has no stored DOCX field");
    const bytes = await apiDownloadFileField(request, matter.id, fileField.id);
    const text = plainDocumentText(await readDocumentXml(bytes));
    expect(
      text,
      "filled DOCX must contain the matter client's display name",
    ).toContain(`Client: ${client.displayName}.`);
    expect(text).toContain(`Governing law: ${GOVERNING_LAW}.`);
    expect(text).not.toMatch(/\{\{|\}\}/u);

    const createdName =
      created.name ?? panic("Filled template document has no name");
    await page.goto(`/workspaces/${matter.id}/${matter.viewId}`, {
      waitUntil: "commit",
    });
    await openSavedView(page, "Table", ready);
    await expect(
      page.getByRole("button", { name: createdName, exact: true }).first(),
    ).toBeVisible(ready);
  },
);
