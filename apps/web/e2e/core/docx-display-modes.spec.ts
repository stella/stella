import { panic } from "better-result";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { parseStreamingXml, type XmlElement } from "@stll/docx-core/xml";
import { ZipArchive } from "@stll/docx-core/zip";
import {
  DISPLAY_MODES,
  type DisplayMode,
} from "@stll/folio-core/managers/EditorModeManager";

import messages from "../../src/i18n/langs/en.json" with { type: "json" };
import { apiDownloadFileField, apiUploadDocx } from "../helpers/api";
import {
  findFileFieldForProperty,
  plainDocumentText,
  readDocumentVersionIds,
  readDocumentXml,
  readEntity,
} from "../helpers/docx";
import { openSavedView } from "../helpers/saved-views";
import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS } from "../helpers/wait-budgets";
import { createTestWorkspace, deleteTestWorkspace } from "../helpers/workspace";
import { CORE_WORKFLOW } from "./workflows";

const labels = messages.folio.markupView;
const views = {
  "all-markup": {
    label: labels.allMarkup,
    tag: CORE_WORKFLOW.allMarkup,
    days: "3060",
  },
  "simple-markup": {
    label: labels.simple,
    tag: CORE_WORKFLOW.simpleMarkup,
    days: "60",
  },
  "no-markup": {
    label: labels.noMarkup,
    tag: CORE_WORKFLOW.noMarkup,
    days: "60",
  },
  original: {
    label: labels.original,
    tag: CORE_WORKFLOW.originalMarkup,
    days: "30",
  },
} as const satisfies Record<
  DisplayMode,
  { label: string; tag: string; days: string }
>;

const trackedDocument = async () => {
  const zip = await ZipArchive.read(
    await readFile(
      path.resolve(import.meta.dirname, "../fixtures/simple.docx"),
    ),
  );
  zip.set(
    "word/document.xml",
    `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body><w:p>
    <w:r><w:t xml:space="preserve">Notice: </w:t></w:r>
    <w:del w:id="7" w:author="Reviewer" w:date="2026-01-05T10:00:00Z"><w:r><w:delText>30</w:delText></w:r></w:del>
    <w:ins w:id="8" w:author="Reviewer" w:date="2026-01-05T10:00:00Z"><w:r><w:t>60</w:t></w:r></w:ins>
    <w:r><w:t xml:space="preserve"> days</w:t></w:r>
  </w:p></w:body>
</w:document>`,
  );
  return Buffer.from(await zip.generate({ compression: "store" }));
};

// Text alone cannot distinguish preserved revisions from flattened markup.
const descendants = (node: XmlElement): XmlElement[] => [
  node,
  ...(node.elements ?? []).flatMap(descendants),
];

const revisions = (xml: string) => {
  const parsed = parseStreamingXml(xml);
  if (parsed.status !== "parsed") {
    return panic("Invalid DOCX document XML");
  }
  return descendants(parsed.value)
    .filter((node) => node.name === "w:ins" || node.name === "w:del")
    .map((node) => ({
      kind: node.name,
      id: node.attributes?.["w:id"],
      author: node.attributes?.["w:author"],
      date: node.attributes?.["w:date"],
      text: descendants(node)
        .filter(
          (run) => run.name === (node.name === "w:del" ? "w:delText" : "w:t"),
        )
        .flatMap((run) => run.elements ?? [])
        .map((leaf) => leaf.text)
        .join(""),
    }));
};

for (const mode of DISPLAY_MODES) {
  const { tag, label } = views[mode];
  test(
    `reviewing in ${label} and editing in All Markup preserves tracked changes`,
    { tag },
    async ({ page, request }, testInfo) => {
      const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_45_SECONDS_MS };
      const workspace = await createTestWorkspace(request, "docx-review-mode");
      try {
        const name = "Notice period.docx";
        const buffer = await trackedDocument();
        const initialXml = await readDocumentXml(buffer);
        const initialChanges = revisions(initialXml);
        expect(initialChanges.map(({ text }) => text)).toEqual(["30", "60"]);
        const { entityId } = await apiUploadDocx(
          request,
          workspace.id,
          workspace.filePropertyId,
          { name, mimeType: DOCX_MIME_TYPE, buffer },
        );
        const history = async () =>
          await readDocumentVersionIds(
            request,
            `/entities/${workspace.id}/entity/${entityId}`,
          );
        const before = await history();
        const pane = page.locator('[data-slot="inspector-dock-pane"]');
        const runs = pane.locator(".layout-run-text:visible");
        const tail = runs.filter({ hasText: "days" });
        // The view's picker stands in the toolbar's "…" menu, which opens
        // outside the pane.
        const tools = pane.getByRole("button", { name: "More formatting" });
        const display = (view: DisplayMode) =>
          page.locator('[data-slot="select-trigger"]:visible').filter({
            hasText: views[view].label,
          });
        const checkText = async (view: DisplayMode, suffix: string) => {
          await expect
            .poll(
              async () =>
                (await runs.allTextContents()).join("").replaceAll(/\s/gu, ""),
              ready,
            )
            .toBe(`Notice:${views[view].days}days${suffix}`);
        };
        const choose = async (from: DisplayMode, to: DisplayMode) => {
          await tools.click(ready);
          await expect(display(from)).toBeVisible(ready);
          if (from !== to) {
            await display(from).click(ready);
            await page
              .getByRole("option", { exact: true, name: views[to].label })
              .click(ready);
            await expect(display(to)).toBeVisible(ready);
          }
          await page.keyboard.press("Escape");
          await expect(display(to)).toBeHidden(ready);
        };
        const open = async () => {
          await openSavedView(page, "Table", ready);
          await page
            .getByRole("button", { exact: true, name })
            .filter({ hasText: name })
            .click(ready);
          await tail.click(ready);
          await expect(
            pane.locator(
              '[aria-label="Document content"][contenteditable="true"]',
            ),
          ).toBeVisible(ready);
          await expect(tools).toBeVisible(ready);
        };
        await page.context().addCookies((await request.storageState()).cookies);
        await page.goto(`/workspaces/${workspace.id}/${workspace.viewId}`, {
          waitUntil: "domcontentloaded",
        });
        await open();
        await checkText("all-markup", "");
        await choose("all-markup", mode);
        await checkText(mode, "");

        if (mode !== "all-markup") {
          await tail.click();
          await page.keyboard.press("z");
          await expect(
            page
              .locator('[data-slot="toast-title"]')
              .filter({ hasText: /^Switch to All Markup to edit$/u }),
          ).toBeVisible();
          await checkText(mode, "");
          await choose(mode, "all-markup");
          await checkText("all-markup", "");
        }
        await tail.click();
        await page.keyboard.press("End");
        await page.keyboard.press("x");
        await checkText("all-markup", "x");
        await page.keyboard.type("yz");
        await checkText("all-markup", "xyz");
        // Close with a dirty edit while revisions are hidden. The saved
        // bytes must contain the authored revisions, including hidden runs.
        await choose("all-markup", mode);
        await checkText(mode, "xyz");

        await pane
          .locator('[data-slot="inspector-panel-header"]')
          .getByRole("button", { exact: true, name: "Close" })
          .click(ready);
        await expect(tail).toBeHidden(ready);
        await expect.poll(history, ready).toHaveLength(before.length + 1);
        const after = await history();
        expect(after.slice(1)).toEqual(before);
        const field =
          findFileFieldForProperty(
            await readEntity(request, workspace.id, entityId),
            workspace.filePropertyId,
          ) ?? panic("Missing saved DOCX field");
        const bytes = await apiDownloadFileField(
          request,
          workspace.id,
          field.id,
        );
        const xml = await readDocumentXml(bytes);
        expect(plainDocumentText(xml)).toBe("Notice: 60 daysxyz");
        expect(revisions(xml)).toEqual(initialChanges);

        await page.reload({ waitUntil: "domcontentloaded" });
        await open();
        await checkText("all-markup", "xyz");
        await choose("all-markup", mode);
        await checkText(mode, "xyz");
        expect(await history()).toEqual(after);
      } finally {
        await deleteTestWorkspace(request, workspace.id, {
          leave: { page, testInfo },
        });
      }
    },
  );
}
