import { expect, type Page, test } from "@playwright/test";
import { panic } from "better-result";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { OOXML_NS } from "@stll/docx-core/xml/namespaces";
import { ZipArchive } from "@stll/docx-core/zip";

import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "./wait-budgets";

const SAFE_PATH = path.resolve(
  import.meta.dirname,
  "../public/samples/safe.docx",
);
const DOCUMENT_PART = "word/document.xml";
const NOTICE = "This Word document can only be opened for reading.";
const GROUPED_PICTURE = `<w:p><w:r><w:pict xmlns:v="${OOXML_NS.v}"><v:group style="width:100pt;height:50pt" coordsize="100,50">${[
  "One",
  "Two",
]
  .map(
    (text, index) =>
      `<v:rect style="position:absolute;left:${index * 50};top:0;width:50;height:50"><v:textbox><w:txbxContent><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:txbxContent></v:textbox></v:rect>`,
  )
  .join("")}</v:group></w:pict></w:r></w:p>`;

const readSafe = async () => await readFile(SAFE_PATH);

/** The sample document with a grouped picture at its end. */
const withGroupedPicture = async () => {
  const zip = await ZipArchive.read(await readSafe());
  const part =
    (await zip.entry(DOCUMENT_PART)?.text()) ?? panic("Missing document part");
  const end = part.lastIndexOf("<w:sectPr");
  zip.set(
    DOCUMENT_PART,
    part.slice(0, end) + GROUPED_PICTURE + part.slice(end),
  );
  return Buffer.from(await zip.generate());
};

const openFile = async (page: Page, name: string, buffer: Buffer) => {
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Open a .docx" }).click();
  await (
    await chooser
  ).setFiles({
    name,
    buffer,
    mimeType:
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  });
  await expect(page.getByText(name, { exact: true }).first()).toBeVisible({
    timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  });
};

/** Types into the first paragraph and returns the text of the page. */
const typeInto = async (page: Page, text: string) => {
  const paragraph = page
    .locator(".layout-page-content .layout-paragraph")
    .filter({ hasText: "THIS INSTRUMENT AND ANY SECURITIES" })
    .first();
  await expect(paragraph).toBeVisible({
    timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  });
  await paragraph
    .getByText(/OFFERED/u)
    .first()
    .click();
  await page.keyboard.type(text);
  return paragraph;
};

test("a document that opens for reading only says so and takes no text", async ({
  page,
}) => {
  await page.goto("/docx-editor/");
  await openFile(page, "grouped.docx", await withGroupedPicture());
  await expect(page.getByText(NOTICE)).toBeVisible();
  await typeInto(page, "QZQZ");

  // The next document, which can be edited, shows that typing had its time.
  await expect(page.getByText("QZQZ")).toHaveCount(0);
  await openFile(page, "plain.docx", await readSafe());
  await expect(page.getByText(NOTICE)).toHaveCount(0);
  await expect(await typeInto(page, "QZQZ")).toContainText("QZQZ");
});

test("a file that does not open is not called readable", async ({ page }) => {
  await page.goto("/docx-editor/");
  await openFile(page, "broken.docx", Buffer.from("no archive"));
  await expect(page.getByText(/failed to load document/iu)).toBeVisible({
    timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
  });
  await expect(page.getByText(NOTICE)).toHaveCount(0);
});
