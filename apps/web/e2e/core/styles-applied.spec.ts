import { panic } from "better-result";
import * as v from "valibot";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { ZipArchive } from "@stll/docx-core/zip";

import { CORE_WORKFLOW } from "../core/workflows";
import { apiDownloadFileField, apiGet, apiUploadDocx } from "../helpers/api";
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

const ROOT_RELS_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;

const buildStyledDocx = async () => {
  const zip = new ZipArchive();
  zip.set(
    "[Content_Types].xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
</Types>`,
  );
  zip.set("_rels/.rels", ROOT_RELS_XML);
  zip.set(
    "word/_rels/document.xml.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`,
  );
  zip.set(
    "word/document.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:pPr><w:pStyle w:val="${CUSTOM_STYLE_ID}"/></w:pPr><w:r><w:t>Chambers style source.</w:t></w:r></w:p>
  </w:body>
</w:document>`,
  );
  zip.set(
    "word/styles.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
    <w:name w:val="Normal"/>
  </w:style>
  <w:style w:type="paragraph" w:customStyle="1" w:styleId="${CUSTOM_STYLE_ID}">
    <w:name w:val="Chambers Callout"/>
    <w:rPr><w:rFonts w:ascii="${CUSTOM_STYLE_FONT}" w:hAnsi="${CUSTOM_STYLE_FONT}"/><w:color w:val="1B4965"/></w:rPr>
  </w:style>
</w:styles>`,
  );
  return Buffer.from(await zip.generate());
};

const buildLetterheadDocx = async () => {
  const zip = new ZipArchive();
  zip.set(
    "[Content_Types].xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>
</Types>`,
  );
  zip.set("_rels/.rels", ROOT_RELS_XML);
  zip.set(
    "word/_rels/document.xml.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdLetterhead1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header1.xml"/>
</Relationships>`,
  );
  zip.set(
    "word/header1.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:p><w:r><w:t>${LETTERHEAD_MARKER}</w:t></w:r></w:p>
</w:hdr>`,
  );
  zip.set(
    "word/document.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <w:body>
    <w:p><w:r><w:t>Letterhead body.</w:t></w:r></w:p>
    <w:sectPr><w:headerReference w:type="default" r:id="rIdLetterhead1"/></w:sectPr>
  </w:body>
</w:document>`,
  );
  return Buffer.from(await zip.generate());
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
    // Seed one file so the Files view renders the footer Add menu instead of
    // the empty-matter upload prompt.
    await apiUploadDocx(request, matter.id, matter.filePropertyId, {
      name: "Background note.docx",
      mimeType: DOCX_MIME_TYPE,
      buffer: styleBuffer,
    });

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
    const [styleChooser] = await Promise.all([
      page.waitForEvent("filechooser", ready),
      styleDialog.getByRole("button", { name: /Choose file/u }).click(ready),
    ]);
    await styleChooser.setFiles({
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
    const [letterheadChooser] = await Promise.all([
      page.waitForEvent("filechooser", ready),
      letterheadDialog
        .getByRole("button", { name: /Choose file/u })
        .click(ready),
    ]);
    await letterheadChooser.setFiles({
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
      views.find(
        (view) => "layout" in view && view.layout.type === "filesystem",
      ) ?? panic("Matter has no Files view");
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
    await expect(page.getByText(DOCUMENT_NAME).first()).toBeVisible(ready);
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
      .filter((entry) => /^word\/header\d+\.xml$/u.test(entry.path));
    const headerTexts = await Promise.all(
      headerEntries.map(async (entry) => await entry.text()),
    );
    expect(headerTexts.some((xml) => xml.includes(LETTERHEAD_MARKER))).toBe(
      true,
    );
  },
);
