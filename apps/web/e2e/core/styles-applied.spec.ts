import { panic } from "better-result";
import { readFile } from "node:fs/promises";
import path from "node:path";
import * as v from "valibot";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { ZipArchive } from "@stll/docx-core/zip";

import { CORE_WORKFLOW } from "../core/workflows";
import { apiDownloadFileField, apiGet } from "../helpers/api";
import { findFileFieldForProperty, readEntity } from "../helpers/docx";
import { test } from "../helpers/own-organization-test";
import type { ApiOk } from "../helpers/route-mock";
import { expect } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace } from "../helpers/workspace";

type StyleSetList = ApiOk<"v1/style-sets", "get">;
type DocumentDesigns = ApiOk<
  "v1/organization-settings/document-designs",
  "get"
>;
type ViewList = ApiOk<"v1/views/:workspaceId", "get">;

const STYLE_SET_NAME = "Chambers Serif";
const CUSTOM_STYLE_ID = "ChambersCallout";
const CUSTOM_STYLE_FONT = "Georgia";
const LETTERHEAD_NAME = "Prague Chambers Letterhead";
const LETTERHEAD_MARKER = "Kralova Legal Chambers";
const DOCUMENT_NAME = "Shareholders opinion";

const createdDocumentSchema = v.object({
  entityId: v.pipe(v.string(), v.nonEmpty()),
  fieldId: v.pipe(v.string(), v.nonEmpty()),
});

const buildStyledDocx = async () => {
  const baseBytes = await readFile(
    path.resolve(import.meta.dirname, "../fixtures/simple.docx"),
  );
  const zip = await ZipArchive.read(baseBytes);
  const stylesXml =
    (await zip.entry("word/styles.xml")?.text()) ??
    panic("Fixture DOCX is missing word/styles.xml");
  const customStyle = [
    `<w:style w:type="paragraph" w:customStyle="1" w:styleId="${CUSTOM_STYLE_ID}">`,
    `<w:name w:val="Chambers Callout"/>`,
    `<w:rPr><w:rFonts w:ascii="${CUSTOM_STYLE_FONT}" w:hAnsi="${CUSTOM_STYLE_FONT}"/><w:color w:val="1B4965"/></w:rPr>`,
    `</w:style>`,
  ].join("");
  zip.set(
    "word/styles.xml",
    stylesXml.replace("</w:styles>", () => `${customStyle}</w:styles>`),
  );
  return Buffer.from(await zip.toUint8Array());
};

const buildLetterheadDocx = async () => {
  const baseBytes = await readFile(
    path.resolve(import.meta.dirname, "../fixtures/simple.docx"),
  );
  const zip = await ZipArchive.read(baseBytes);
  const contentTypes =
    (await zip.entry("[Content_Types].xml")?.text()) ??
    panic("Fixture DOCX is missing [Content_Types].xml");
  const rels =
    (await zip.entry("word/_rels/document.xml.rels")?.text()) ??
    panic("Fixture DOCX is missing word/_rels/document.xml.rels");
  const documentXml =
    (await zip.entry("word/document.xml")?.text()) ??
    panic("Fixture DOCX is missing word/document.xml");

  const headerXml = [
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
    `<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">`,
    `<w:p><w:r><w:t>${LETTERHEAD_MARKER}</w:t></w:r></w:p>`,
    `</w:hdr>`,
  ].join("");
  zip.set("word/header1.xml", headerXml);
  zip.set(
    "[Content_Types].xml",
    contentTypes.replace(
      "</Types>",
      `<Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/></Types>`,
    ),
  );
  zip.set(
    "word/_rels/document.xml.rels",
    rels.replace(
      "</Relationships>",
      `<Relationship Id="rIdLetterhead1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header1.xml"/></Relationships>`,
    ),
  );
  const headerRef = `<w:headerReference w:type="default" r:id="rIdLetterhead1"/>`;
  const updatedDocumentXml = documentXml.includes("<w:sectPr")
    ? documentXml.replace(
        /<w:sectPr([^>]*)>/u,
        (_match, attrs: string) => `<w:sectPr${attrs}>${headerRef}`,
      )
    : documentXml.replace(
        "</w:body>",
        () => `<w:sectPr>${headerRef}</w:sectPr></w:body>`,
      );
  zip.set(
    "word/document.xml",
    updatedDocumentXml.includes("xmlns:r=")
      ? updatedDocumentXml
      : updatedDocumentXml.replace(
          "<w:document ",
          `<w:document xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" `,
        ),
  );
  return Buffer.from(await zip.toUint8Array());
};

test(
  "a custom style set and letterhead are applied to a newly created DOCX document",
  { tag: CORE_WORKFLOW.stylesApplied },
  async ({ page, request }) => {
    const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };
    const matter = await createTestWorkspace(request, "styled-brief");
    const [styleBuffer, letterheadBuffer] = await Promise.all([
      buildStyledDocx(),
      buildLetterheadDocx(),
    ]);

    // 1. Import a custom style set and upload a letterhead on /knowledge/styles.
    await page.goto("/knowledge/styles", { waitUntil: "commit" });
    await page
      .getByRole("button", { name: "Add", exact: true })
      .first()
      .click(ready);
    await page
      .getByRole("menuitem", { name: "Import style set", exact: true })
      .click(ready);

    const styleDialog = page.getByRole("dialog", { name: "Import style set" });
    await styleDialog
      .getByRole("textbox", { name: "Name", exact: true })
      .fill(STYLE_SET_NAME);
    await styleDialog.locator('input[type="file"]').setInputFiles({
      name: "chambers-serif.docx",
      mimeType: DOCX_MIME_TYPE,
      buffer: styleBuffer,
    });
    await styleDialog
      .getByRole("button", { name: "Save", exact: true })
      .click(ready);
    await expect(styleDialog).toBeHidden(ready);

    await expect
      .poll(
        async () =>
          (await apiGet<StyleSetList>(request, "/style-sets")).items.some(
            (item) => item.name === STYLE_SET_NAME,
          ),
        ready,
      )
      .toBe(true);

    await page
      .getByRole("button", { name: "Add letterhead", exact: true })
      .click(ready);
    const letterheadDialog = page.getByRole("dialog", {
      name: "Add letterhead",
    });
    await letterheadDialog
      .getByRole("textbox", { name: "Letterhead name", exact: true })
      .fill(LETTERHEAD_NAME);
    await letterheadDialog.locator('input[type="file"]').setInputFiles({
      name: "chambers-letterhead.docx",
      mimeType: DOCX_MIME_TYPE,
      buffer: letterheadBuffer,
    });
    await letterheadDialog
      .getByRole("button", { name: "Save", exact: true })
      .click(ready);
    await expect(letterheadDialog).toBeHidden(ready);

    await expect
      .poll(
        async () =>
          (
            await apiGet<DocumentDesigns>(
              request,
              "/organization-settings/document-designs",
            )
          ).letterheads.some((item) => item.name === LETTERHEAD_NAME),
        ready,
      )
      .toBe(true);

    // 2. Create a new DOCX document in the matter's Files view using both style set and letterhead.
    const views = await apiGet<ViewList>(request, `/views/${matter.id}`);
    const filesView =
      views.find((view) => view.layout.type === "filesystem") ??
      panic("Matter has no Files view");
    await page.goto(`/workspaces/${matter.id}/${filesView.id}`, {
      waitUntil: "commit",
    });
    await page
      .getByRole("button", { name: "Add", exact: true })
      .first()
      .click(ready);
    await page
      .getByRole("menuitem", { name: "New DOCX document", exact: true })
      .click(ready);

    const composer = page.getByRole("dialog", { name: "New DOCX document" });
    await composer
      .getByRole("textbox", { name: "Name", exact: true })
      .fill(DOCUMENT_NAME);
    await composer
      .getByRole("button", { name: "Customize", exact: true })
      .click(ready);

    await composer
      .getByRole("combobox", { name: "Style Sets" })
      .first()
      .click(ready);
    await page
      .getByRole("option", { name: STYLE_SET_NAME, exact: true })
      .click(ready);

    await composer
      .getByRole("combobox", { name: "Letterhead" })
      .first()
      .click(ready);
    await page
      .getByRole("option", { name: LETTERHEAD_NAME, exact: true })
      .click(ready);

    const [createdResponse] = await Promise.all([
      page.waitForResponse(
        (response) =>
          response.request().method() === "PUT" &&
          new URL(response.url()).pathname.replace(/\/$/u, "") ===
            `/v1/entities/${matter.id}/blank-document-from-style-set`,
        ready,
      ),
      composer
        .getByRole("button", { name: "Create", exact: true })
        .click(ready),
    ]);
    expect(createdResponse.ok()).toBe(true);
    await expect(composer).toBeHidden(ready);

    const created = v.parse(
      createdDocumentSchema,
      await createdResponse.json(),
    );

    // 3. Reload, verify on screen, read back the entity and inspect the downloaded DOCX styles and header.
    await page.reload({ waitUntil: "commit" });
    await expect(
      page.getByText(`${DOCUMENT_NAME}.docx`, { exact: true }).first(),
    ).toBeVisible(ready);
    const storedEntity = await readEntity(request, matter.id, created.entityId);
    const fileField =
      findFileFieldForProperty(storedEntity, matter.filePropertyId) ??
      panic("Created styled document has no file field");
    expect(fileField.id).toBe(created.fieldId);

    const downloadedBytes = await apiDownloadFileField(
      request,
      matter.id,
      fileField.id,
    );
    const downloadedZip = await ZipArchive.read(downloadedBytes);
    const downloadedStyles =
      (await downloadedZip.entry("word/styles.xml")?.text()) ??
      panic("Downloaded DOCX is missing word/styles.xml");
    expect(
      downloadedStyles,
      "downloaded DOCX includes the imported custom style",
    ).toContain(CUSTOM_STYLE_ID);
    expect(downloadedStyles).toContain(CUSTOM_STYLE_FONT);

    const headerEntries = downloadedZip
      .entries()
      .filter((entry) => /^word\/header\d+\.xml$/u.test(entry.name));
    const headerTexts = await Promise.all(
      headerEntries.map(async (entry) => await entry.text()),
    );
    expect(headerTexts.some((xml) => xml.includes(LETTERHEAD_MARKER))).toBe(
      true,
    );
  },
);
