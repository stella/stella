import { expect, test } from "bun:test";
import { ok } from "node:assert";

import type { DocumentStarter } from "@stll/api-contract/document-design";
import { applyDocumentLetterhead } from "@stll/docx-authoring/letterhead";
import {
  headingLevelOf,
  paragraphNumberingReferenceId,
  resolveNumberingLevel,
} from "@stll/docx-core/model";
import { readDocxZip } from "@stll/docx-core/zip";
import {
  createDocx,
  createEmptyDocument,
  createStellaStyleDocumentPreset,
  FolioDocxReviewer,
  paragraph,
} from "@stll/folio-core/server";

import { letterheadTemplate } from "@/api/tests/helpers/template-stories";

import { createDocumentStarter } from "./starter";

const cover = {
  title: "Dohoda o vypořádání",
  subtitle: "Převod rozpracovaného díla",
};
const contents = {
  heading: "Obsah",
  placeholder: "Aktualizujte obsah dokumentu.",
};
const terms = {
  heading: "Předmět dohody",
  subheading: "Předání díla",
  paragraph: "Zhotovitel předá dílo nejpozději 14. ledna 2027.",
};
const body = {
  kind: "agreement",
  ...terms,
  signature: "Za zhotovitele",
} as const;
const annex = {
  label: "Příloha",
  heading: "Předávací zápis",
  paragraph: "Rozsah převzatého díla",
};
const full = { cover, contents, body, annex } satisfies DocumentStarter;

async function build(
  starter: DocumentStarter,
  preset = createStellaStyleDocumentPreset(),
) {
  const snapshot = structuredClone(preset);
  const bytes = await createDocx(createDocumentStarter({ preset, starter }));
  expect(preset).toEqual(snapshot);
  const zip = await readDocxZip(new Uint8Array(bytes));
  const xml = await zip.entry("word/document.xml")?.text();
  expect(xml?.match(/<w:sectPr\b/gu)).toHaveLength(1);
  const doc = (await FolioDocxReviewer.fromBuffer(bytes)).toDocument();
  return { bytes, doc, zip, xml };
}

test("a cover, field, two-level agreement and annex survive opening", async () => {
  const { doc, xml, zip } = await build(full);
  expect(xml).toContain(cover.title);
  expect(xml).toContain(body.signature);
  expect(xml).toContain(annex.heading);
  expect(xml?.match(/<w:pageBreakBefore\b/gu)).toHaveLength(3);
  expect(xml).toContain("TOC ");
  expect(xml).toContain("w:dirty=");
  expect(await zip.entry("word/settings.xml")?.text()).toContain(
    "updateFields",
  );
  const paragraphs = doc.package.document.content.filter(
    (block) => block.type === "paragraph",
  );
  const headings = paragraphs.filter(
    (p) => headingLevelOf(p.formatting?.outlineLevel) !== undefined,
  );
  expect(
    headings.map((p) => headingLevelOf(p.formatting?.outlineLevel)),
  ).toEqual([0, 1, 0]);
  const numbers = headings.map((p) =>
    paragraphNumberingReferenceId(p.formatting?.numPr),
  );
  const [main, sub, appendix] = numbers;
  const definitions = doc.package.numbering;
  ok(definitions && main !== undefined && appendix !== undefined);
  expect(main).toBeGreaterThan(0);
  expect(sub).toBe(main);
  expect(appendix).toBeGreaterThan(0);
  expect(appendix).not.toBe(main);
  expect(resolveNumberingLevel(definitions, main, 1)).toMatchObject({
    kind: "level",
    level: { lvlText: "%1.%2" },
  });
  expect(resolveNumberingLevel(definitions, appendix, 0)).toMatchObject({
    kind: "level",
    level: { numFmt: "upperLetter", lvlText: "Příloha %1" },
  });
});

test("plain text and lists use imported styles and preserve custom paper size", async () => {
  const preset = createStellaStyleDocumentPreset();
  preset.sectionProperties.pageWidth = 12_240;
  preset.sectionProperties.pageHeight = 15_840;
  preset.styleSet.initialParagraphStyleId = "FirmText";
  preset.styleSet.styles.styles = [
    {
      type: "paragraph",
      styleId: "FirmText",
      name: "Dopis",
      default: true,
      rPr: { fontSize: 31 },
    },
    {
      type: "paragraph",
      styleId: "FirmH1",
      name: "Nadpis",
      pPr: { outlineLevel: { kind: "heading", level: 0 } },
    },
    {
      type: "paragraph",
      styleId: "FirmH2",
      name: "Podnadpis",
      pPr: { outlineLevel: { kind: "heading", level: 1 } },
    },
  ];
  delete preset.styleSet.numbering;
  const { xml, doc } = await build(
    { body: { kind: "outline", ...terms } },
    preset,
  );
  expect(xml).toContain("FirmH1");
  expect(xml).toContain("FirmH2");
  expect(xml).toContain("FirmText");
  expect(xml).not.toContain(body.signature);
  expect(xml).not.toContain("TOC ");
  expect(doc.package.document.finalSectionProperties?.pageWidth).toBe(12_240);
  expect(
    doc.package.styles?.styles.find((s) => s.styleId === "FirmText")?.rPr
      ?.fontSize,
  ).toBe(31);
  expect(doc.package.numbering?.nums).toHaveLength(1);
});

test("the blank path and each standalone part remain independent", async () => {
  const preset = createStellaStyleDocumentPreset();
  for (const part of [{ cover }, { body }, { annex }]) {
    const { xml } = await build(part, preset);
    expect(xml?.includes(cover.title)).toBe("cover" in part);
    expect(xml?.includes(body.signature)).toBe("body" in part);
    expect(xml?.includes(annex.heading)).toBe("annex" in part);
    expect(xml).not.toContain("TOC ");
  }
  const fresh = createEmptyDocument({ preset });
  expect(fresh.package.document.content).toHaveLength(1);
});

test("applying a first-page letterhead and editing a title retains fields and both lists", async () => {
  const { bytes } = await build(full);
  const result = (
    await applyDocumentLetterhead({
      document: new Uint8Array(bytes),
      letterhead: await letterheadTemplate("Právní oddělení", "first"),
      kind: "generated",
    })
  ).unwrap();
  const reopened = (
    await FolioDocxReviewer.fromBuffer(Uint8Array.from(result).buffer)
  ).toDocument();
  const first = reopened.package.document.content.at(0);
  ok(first?.type === "paragraph");
  const amended = "Dohoda o vypořádání závazků";
  reopened.package.document.content[0] = paragraph(amended, first.formatting);
  const saved = await createDocx(reopened);
  const edited = await readDocxZip(new Uint8Array(saved));
  const xml = await edited.entry("word/document.xml")?.text();
  expect(xml).toContain(amended);
  expect(xml).not.toContain(">Agreement<");
  expect(xml).toContain("TOC ");
  expect(xml?.match(/<w:sectPr\b/gu)).toHaveLength(1);
  expect(xml).toContain("headerReference");
  expect(xml).toContain('w:type="first"');
  expect(await edited.entry("word/header1.xml")?.text()).toContain(
    "Právní oddělení",
  );
  const second = (await FolioDocxReviewer.fromBuffer(saved)).toDocument();
  const ids = new Set(
    second.package.document.content.flatMap((p) =>
      p.type === "paragraph"
        ? [paragraphNumberingReferenceId(p.formatting?.numPr)]
        : [],
    ),
  );
  ids.delete(undefined);
  expect(ids.size).toBe(2);
});
