import { describe, expect, test } from "bun:test";

import { headingOutlineLevel, type Paragraph } from "@stll/docx-core/model";

import { type DocxIngestionInput, ingestDocxDocument } from "./ingest-docx";

const makeParagraph = (
  text: string,
  options: {
    styleId?: string;
    bold?: boolean;
    footnoteIds?: number[];
    endnoteIds?: number[];
  } = {},
): Paragraph => ({
  type: "paragraph",
  ...(options.styleId ? { formatting: { styleId: options.styleId } } : {}),
  content: [
    {
      type: "run",
      ...(options.bold ? { formatting: { bold: true } } : {}),
      content: [
        { type: "text", text },
        ...(options.footnoteIds ?? []).map((id) => ({
          type: "footnoteRef" as const,
          id,
        })),
        ...(options.endnoteIds ?? []).map((id) => ({
          type: "endnoteRef" as const,
          id,
        })),
      ],
    },
  ],
});

const createFixtureDocument = (): DocxIngestionInput => ({
  package: {
    styles: {
      styles: [
        {
          styleId: "BaseHeading",
          name: "Base Heading",
          type: "paragraph",
          pPr: { outlineLevel: headingOutlineLevel(0) },
        },
        {
          styleId: "ChapterTitle",
          name: "Chapter Title",
          type: "paragraph",
          basedOn: "BaseHeading",
        },
        {
          styleId: "Nadpis2",
          name: "Nadpis 2",
          type: "paragraph",
        },
      ],
    },
    footnotes: [
      {
        type: "footnote",
        id: 1,
        noteType: "normal",
        content: [makeParagraph("Supreme Court 25 Cdo 1234/2020.")],
      },
      {
        type: "footnote",
        id: 0,
        noteType: "separator",
        content: [makeParagraph("---")],
      },
    ],
    endnotes: [
      {
        type: "endnote",
        id: 1,
        noteType: "normal",
        content: [makeParagraph("Editorial note on transitional rules.")],
      },
    ],
    document: {
      content: [
        makeParagraph("§ 1729 Pre-contractual liability", {
          styleId: "ChapterTitle",
        }),
        makeParagraph("Body paragraph citing case law.", {
          bold: true,
          footnoteIds: [1],
        }),
        makeParagraph("Second paragraph with endnote.", {
          endnoteIds: [1],
        }),
        {
          type: "table",
          rows: [
            {
              type: "tableRow",
              cells: [
                { type: "tableCell", content: [makeParagraph("Criterion")] },
                { type: "tableCell", content: [makeParagraph("Requirement")] },
              ],
            },
            {
              type: "tableRow",
              cells: [
                { type: "tableCell", content: [makeParagraph("Stage")] },
                {
                  type: "tableCell",
                  content: [makeParagraph("Near conclusion")],
                },
              ],
            },
          ],
        },
        makeParagraph("§ 1730 Protection of confidential information", {
          styleId: "Nadpis2",
        }),
        makeParagraph("Repeated footnote reference across shards.", {
          footnoteIds: [1],
        }),
        makeParagraph("Extra paragraph 1."),
        makeParagraph("Extra paragraph 2."),
        makeParagraph("Extra paragraph 3."),
      ],
    },
  },
});

describe("ingestDocxDocument", () => {
  test("resolves inherited heading styles, tables, footnotes, endnotes, and cross-shard repeated notes", () => {
    const book = ingestDocxDocument(createFixtureDocument());

    expect(book.completenessManifest.sourceFormat).toBe("docx");
    expect(book.completenessManifest.truncated).toBe(false);
    expect(book.completenessManifest.expectedUnits).toBe(9);
    expect(book.completenessManifest.extractedUnits).toBe(9);
    expect(book.completenessManifest.footnoteCount).toBe(1);
    expect(book.completenessManifest.endnoteCount).toBe(1);
    expect(book.completenessManifest.warnings).toEqual([]);

    expect(book.sections).toHaveLength(2);
    const first = book.sections.at(0);
    const second = book.sections.at(1);
    expect(first?.title).toBe("§ 1729 Pre-contractual liability");
    expect(first?.headingLevel).toBe(1);
    expect(first?.notes.map((n) => n.noteId)).toEqual(["fn:1", "en:1"]);
    expect(first?.blocks.some((b) => b.type === "table")).toBe(true);

    // Repeated footnote fn:1 referenced in section 2 is attached locally too.
    expect(second?.title).toBe("§ 1730 Protection of confidential information");
    expect(second?.headingLevel).toBe(2);
    expect(second?.notes.map((n) => n.noteId)).toEqual(["fn:1"]);

    // Hierarchical TOC nests level 2 under level 1.
    expect(book.toc).toHaveLength(1);
    expect(book.toc.at(0)?.children).toHaveLength(1);
  });

  test("sub-splits oversized chapters when exceeding maxBlocksPerShard", () => {
    const book = ingestDocxDocument(createFixtureDocument(), {
      maxBlocksPerShard: 3,
    });

    expect(book.sections.length).toBeGreaterThan(2);
    for (const section of book.sections) {
      expect(section.blocks.length).toBeLessThanOrEqual(3);
    }
    expect(book.sections.some((s) => s.title.endsWith("(cont.)"))).toBe(true);
  });
});
