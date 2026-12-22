import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import { headingOutlineLevel, type Paragraph } from "@stll/docx-core/model";

import { bindBookSections } from "./bind-book-sections";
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

  test("sub-splits oversized chapters with bounded part numbering", () => {
    const book = ingestDocxDocument(createFixtureDocument(), {
      maxBlocksPerShard: 1,
    });

    expect(book.sections.length).toBeGreaterThan(2);
    for (const section of book.sections) {
      expect(section.blocks.length).toBeLessThanOrEqual(1);
    }
    const splitTitles = book.sections
      .filter((s) => s.title.startsWith("§ 1729"))
      .map((s) => s.title);
    expect(splitTitles).toEqual([
      "§ 1729 Pre-contractual liability",
      "§ 1729 Pre-contractual liability (2/4)",
      "§ 1729 Pre-contractual liability (3/4)",
      "§ 1729 Pre-contractual liability (4/4)",
    ]);
    expect(book.sections.some((s) => s.title.includes("(cont.)"))).toBe(false);
  });

  test("infers structural headings from standalone bold division and provision paragraphs", () => {
    const doc = {
      package: {
        styles: { styles: [] },
        document: {
          content: [
            {
              type: "paragraph" as const,
              content: [
                {
                  type: "run" as const,
                  formatting: { bold: true },
                  content: [
                    { type: "text" as const, text: "Chapter 1 General rules" },
                  ],
                },
              ],
            },
            {
              type: "paragraph" as const,
              content: [
                {
                  type: "run" as const,
                  formatting: { bold: true },
                  content: [
                    { type: "text" as const, text: "§ 51 Duty of care" },
                    { type: "footnoteRef" as const, id: 1 },
                  ],
                },
              ],
            },
            {
              type: "paragraph" as const,
              content: [
                {
                  type: "run" as const,
                  content: [
                    {
                      type: "text" as const,
                      text: "A board member acts with due care.",
                    },
                  ],
                },
              ],
            },
            {
              type: "paragraph" as const,
              content: [
                {
                  type: "run" as const,
                  formatting: { bold: true },
                  content: [
                    {
                      type: "text" as const,
                      text: "Art. 6 Lawfulness of processing",
                    },
                  ],
                },
              ],
            },
            {
              type: "paragraph" as const,
              content: [
                {
                  type: "run" as const,
                  content: [
                    {
                      type: "text" as const,
                      text: "Processing shall be lawful under consent.",
                    },
                  ],
                },
              ],
            },
            {
              type: "paragraph" as const,
              content: [
                {
                  type: "run" as const,
                  formatting: { bold: true },
                  content: [
                    { type: "text" as const, text: "Schedule 1 Remedies" },
                  ],
                },
              ],
            },
            {
              type: "paragraph" as const,
              content: [
                {
                  type: "run" as const,
                  formatting: { bold: true },
                  content: [
                    {
                      type: "text" as const,
                      text: "Section 172 Duty to promote success",
                    },
                  ],
                },
              ],
            },
            {
              type: "paragraph" as const,
              content: [
                {
                  type: "run" as const,
                  formatting: { bold: true },
                  content: [
                    { type: "text" as const, text: "الفصل ١ الأحكام العامة" },
                  ],
                },
              ],
            },
            {
              type: "paragraph" as const,
              content: [
                {
                  type: "run" as const,
                  formatting: { bold: true },
                  content: [
                    { type: "text" as const, text: "المادة ١٢ نطاق التطبيق" },
                  ],
                },
              ],
            },
          ],
        },
        footnotes: [
          {
            type: "footnote" as const,
            id: 1,
            noteType: "normal" as const,
            content: [makeParagraph("Heading footnote.")],
          },
        ],
        endnotes: [],
      },
    };

    const book = ingestDocxDocument(doc);
    expect(
      book.sections.map((s) => ({ title: s.title, level: s.headingLevel })),
    ).toEqual([
      { title: "Chapter 1 General rules", level: 1 },
      { title: "§ 51 Duty of care[1]", level: 2 },
      { title: "Art. 6 Lawfulness of processing", level: 2 },
      { title: "Schedule 1 Remedies", level: 1 },
      { title: "Section 172 Duty to promote success", level: 2 },
      { title: "الفصل ١ الأحكام العامة", level: 1 },
      { title: "المادة ١٢ نطاق التطبيق", level: 2 },
    ]);
    expect(book.toc).toHaveLength(3);
    expect(book.toc.at(0)?.children).toHaveLength(2);
    expect(book.toc.at(1)?.children).toHaveLength(1);
    expect(book.toc.at(2)?.children).toHaveLength(1);
  });

  test("promotes a short bold opening title when a document has no headings", () => {
    const doc = {
      package: {
        styles: { styles: [] },
        document: {
          content: [
            {
              type: "paragraph" as const,
              content: [
                {
                  type: "run" as const,
                  formatting: { bold: true },
                  content: [
                    {
                      type: "text" as const,
                      text: "Practical Guide to Arbitration",
                    },
                  ],
                },
              ],
            },
            {
              type: "paragraph" as const,
              content: [
                {
                  type: "run" as const,
                  content: [
                    {
                      type: "text" as const,
                      text: "Introductory commentary text.",
                    },
                  ],
                },
              ],
            },
          ],
        },
        footnotes: [],
        endnotes: [],
      },
    };

    const book = ingestDocxDocument(doc);
    expect(book.sections).toHaveLength(1);
    expect(book.sections.at(0)?.title).toBe("Practical Guide to Arbitration");
  });

  test("splits standalone legal provision headings styled below H2 into their own TOC sections", () => {
    const doc = {
      package: {
        styles: {
          styles: [
            {
              styleId: "Heading2",
              type: "paragraph" as const,
              name: "heading 2",
            },
            {
              styleId: "H5-center",
              type: "paragraph" as const,
              name: "H5-center",
            },
          ],
        },
        document: {
          content: [
            {
              type: "paragraph" as const,
              formatting: { styleId: "Heading2" },
              content: [
                {
                  type: "run" as const,
                  content: [{ type: "text" as const, text: "PART TWO" }],
                },
              ],
            },
            {
              type: "paragraph" as const,
              formatting: { styleId: "H5-center" },
              content: [
                {
                  type: "run" as const,
                  content: [{ type: "text" as const, text: "§ 655" }],
                },
              ],
            },
            {
              type: "paragraph" as const,
              content: [
                {
                  type: "run" as const,
                  content: [
                    {
                      type: "text" as const,
                      text: "Commentary on section 655.",
                    },
                  ],
                },
              ],
            },
            {
              type: "paragraph" as const,
              formatting: { styleId: "H5-center" },
              content: [
                {
                  type: "run" as const,
                  content: [{ type: "text" as const, text: "§ 656" }],
                },
              ],
            },
            {
              type: "paragraph" as const,
              content: [
                {
                  type: "run" as const,
                  content: [
                    {
                      type: "text" as const,
                      text: "Commentary on section 656.",
                    },
                  ],
                },
              ],
            },
          ],
        },
        footnotes: [],
        endnotes: [],
      },
    };

    const book = ingestDocxDocument(doc);
    expect(book.sections.map((s) => s.title)).toEqual([
      "PART TWO",
      "§ 655",
      "§ 656",
    ]);
    expect(book.sections.at(1)?.headingLevel).toBe(3);
    expect(book.sections.at(1)?.blocks.at(0)).toMatchObject({
      type: "heading",
      level: 3,
      plainText: "§ 655",
    });
  });

  test("keeps internal subheadings visually subordinate to the provision section title", () => {
    const doc = {
      package: {
        styles: {
          styles: [
            {
              styleId: "H5-center",
              type: "paragraph" as const,
              name: "H5-center",
            },
            {
              styleId: "H4-vlevo",
              type: "paragraph" as const,
              name: "H4-vlevo",
            },
            {
              styleId: "H3-vlevo",
              type: "paragraph" as const,
              name: "H3-vlevo",
            },
          ],
        },
        document: {
          content: [
            {
              type: "paragraph" as const,
              formatting: { styleId: "H5-center" },
              content: [
                {
                  type: "run" as const,
                  content: [{ type: "text" as const, text: "§ 655" }],
                },
              ],
            },
            {
              type: "paragraph" as const,
              formatting: { styleId: "H4-vlevo" },
              content: [
                {
                  type: "run" as const,
                  content: [{ type: "text" as const, text: "Overview:" }],
                },
              ],
            },
            {
              type: "paragraph" as const,
              formatting: { styleId: "H3-vlevo" },
              content: [
                {
                  type: "run" as const,
                  content: [{ type: "text" as const, text: "Case Law:" }],
                },
              ],
            },
          ],
        },
        footnotes: [],
        endnotes: [],
      },
    };

    const book = ingestDocxDocument(doc);
    expect(book.sections).toHaveLength(1);
    const headings = book.sections
      .at(0)
      ?.blocks.filter((b) => b.type === "heading")
      .map((b) => ({ level: b.level, text: b.plainText }));
    expect(headings).toEqual([
      { level: 3, text: "§ 655" },
      { level: 4, text: "Overview:" },
      { level: 4, text: "Case Law:" },
    ]);
  });

  test("splits H3 chapters into sections when a monograph skips H2 headings", () => {
    const doc = {
      package: {
        styles: {
          styles: [
            {
              styleId: "Heading1",
              type: "paragraph" as const,
              name: "heading 1",
            },
            {
              styleId: "Heading3",
              type: "paragraph" as const,
              name: "heading 3",
            },
          ],
        },
        document: {
          content: [
            {
              type: "paragraph" as const,
              formatting: { styleId: "Heading1" },
              content: [
                {
                  type: "run" as const,
                  content: [
                    {
                      type: "text" as const,
                      text: "Methods of Legal Interpretation",
                    },
                  ],
                },
              ],
            },
            {
              type: "paragraph" as const,
              formatting: { styleId: "Heading3" },
              content: [
                {
                  type: "run" as const,
                  content: [{ type: "text" as const, text: "Introduction" }],
                },
              ],
            },
            {
              type: "paragraph" as const,
              content: [
                {
                  type: "run" as const,
                  content: [{ type: "text" as const, text: "Opening text." }],
                },
              ],
            },
            {
              type: "paragraph" as const,
              formatting: { styleId: "Heading3" },
              content: [
                {
                  type: "run" as const,
                  content: [{ type: "text" as const, text: "Chapter One" }],
                },
              ],
            },
            {
              type: "paragraph" as const,
              content: [
                {
                  type: "run" as const,
                  content: [
                    { type: "text" as const, text: "First chapter text." },
                  ],
                },
              ],
            },
          ],
        },
        footnotes: [],
        endnotes: [],
      },
    };

    const book = ingestDocxDocument(doc);
    expect(book.sections.map((s) => s.title)).toEqual([
      "Methods of Legal Interpretation",
      "Introduction",
      "Chapter One",
    ]);
  });
});

describe("book outline", () => {
  const heading = (level: number, text: string) =>
    makeParagraph(text, { styleId: `Heading${String(level)}` });

  test("pairs labels across spacers, keeps source anchors and scopes provisions to their divisions", () => {
    const content = [
      heading(1, "Contracts"),
      heading(2, "Part II"),
      heading(2, "Formation"),
      heading(3, "2.1"),
      makeParagraph(" "),
      heading(3, "Offers"),
      heading(5, "§ 12aa"),
      heading(5, "[Time limits]"),
      heading(4, "Discussion"),
      makeParagraph("A timely reply."),
      heading(5, "§ 12aaa"),
      heading(5, "Revocation"),
      makeParagraph("A second reply."),
      heading(3, "2.2"),
      heading(3, "Acceptance"),
      heading(5, "§ 13"),
      heading(5, "§ 14"),
    ];
    const book = ingestDocxDocument({ package: { document: { content } } });
    expect(
      book.sections.map(({ title, parentSectionIndex }) => [
        title,
        parentSectionIndex,
      ]),
    ).toEqual([
      ["Contracts", null],
      ["Part II Formation", 0],
      ["2.1 Offers", 1],
      ["§ 12aa [Time limits]", 2],
      ["§ 12aaa Revocation", 2],
      ["2.2 Acceptance", 1],
      ["§ 13", 5],
      ["§ 14", 5],
    ]);
    const blocks = book.sections.flatMap((section) => section.blocks);
    expect(blocks.map((block) => block.anchorId)).toEqual(
      Array.from({ length: content.length - 1 }, (_, i) => `b-${String(i)}`),
    );
    expect(book.sections.at(3)?.plainText).toBe(
      "§ 12aa\n\n[Time limits]\n\nDiscussion\n\nA timely reply.",
    );
    expect(book.sections.at(3)?.blocks.at(2)).toMatchObject({
      type: "heading",
      level: 5,
    });
  });

  test("respects intervening prose, unrelated headings and bold editorial captions", () => {
    const content = [
      heading(1, "Introduction"),
      heading(1, "Remedies"),
      makeParagraph("§ 1", { bold: true }),
      makeParagraph("[Notice]", { bold: true }),
      makeParagraph("§ 2", { bold: true }),
      makeParagraph("Written form."),
      heading(2, "Delivery"),
    ];
    expect(
      ingestDocxDocument({ package: { document: { content } } }).sections.map(
        (section) => section.title,
      ),
    ).toEqual(["Introduction", "Remedies", "§ 1 [Notice]", "§ 2", "Delivery"]);
  });
});

test("binds section parents and outline ids within each occurrence of a book part", () => {
  const book = ingestDocxDocument(createFixtureDocument());
  const first = bindBookSections(book);
  const second = bindBookSections(book, {
    slugPrefix: "volume2",
    sectionIndexOffset: first.rows.length,
  });
  for (const { rows, toc } of [first, second]) {
    const root = rows.at(0);
    const child = rows.at(1);
    expect(root?.parentSectionId).toBeNull();
    expect(child?.parentSectionId).toBe(root?.id);
    expect(toc.at(0)?.children.at(0)).toMatchObject({
      sectionId: child?.id,
      slug: child?.slug,
      sectionIndex: child?.sectionIndex,
    });
  }
  expect(second.rows.at(0)?.id).not.toBe(first.rows.at(0)?.id);
  expect(second.rows.at(1)?.sectionIndex).toBe(first.rows.length + 1);
  const child = first.rows.at(1) ?? panic("Expected a child section");
  expect(second.rows.at(1)?.slug).toBe(`volume2--${child.slug}`);
});

test("centered provision labels can carry linked references without absorbing cross-references", () => {
  const linked = (target: string): Paragraph => ({
    type: "paragraph",
    formatting: { alignment: "center" },
    content: [
      ...makeParagraph("§ 42b\u00a0[").content,
      {
        type: "hyperlink",
        href: "https://example.org/law",
        children: [
          { type: "run", content: [{ type: "text", text: `Read ${target}` }] },
        ],
      },
      ...makeParagraph("]").content,
    ],
  });
  const content = [
    makeParagraph("Scope", { styleId: "Heading1" }),
    linked("§ 42b"),
    makeParagraph("Notice is required."),
    linked("§ 43"),
    { ...linked("§ 42b"), formatting: {} },
    makeParagraph("§ 43", { styleId: "Heading2" }),
  ];
  const book = ingestDocxDocument({ package: { document: { content } } });
  expect(book.sections.map((section) => section.title)).toEqual([
    "Scope",
    "§ 42b",
    "§ 43",
  ]);
  expect(book.sections.at(1)?.blocks.map((block) => block.type)).toEqual([
    "heading",
    "paragraph",
    "paragraph",
    "paragraph",
  ]);
  expect(book.sections.at(1)?.blocks.at(0)?.plainText).toBe(
    "§ 42b\u00a0[Read § 42b]",
  );
});

test("numbered chapter titles after a source line name the whole part even across shards", () => {
  for (const title of ["2. Remedies", "2.3 Written notice", "2.3.1 Delivery"]) {
    const content = [
      makeParagraph("Law of contracts, second edition"),
      makeParagraph(title, { bold: true }),
      makeParagraph("Send a letter."),
    ];
    const doc = { package: { document: { content } } };
    expect(
      ingestDocxDocument(doc).sections.map((section) => section.title),
    ).toEqual([title]);
    const split = ingestDocxDocument(doc, { maxBlocksPerShard: 1 });
    expect(split.sections.map((section) => section.title)).toEqual([
      title,
      `${title} (2/3)`,
      `${title} (3/3)`,
    ]);
    expect(split.sections.flatMap((section) => section.blocks)).toEqual(
      ingestDocxDocument(doc).sections.at(0)?.blocks ?? [],
    );
  }
});
