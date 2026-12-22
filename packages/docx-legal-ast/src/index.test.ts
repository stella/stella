import { describe, expect, test } from "bun:test";

import {
  BODY_TEXT_OUTLINE_LEVEL,
  headingOutlineLevel,
  type Paragraph as FolioParagraph,
  type Style,
} from "@stll/docx-core/model";

import {
  createDocxHeadingResolver,
  extractDocxParagraphInlines,
  inferImplicitLegalHeadingLevel,
  isLegalProvisionHeadingText,
} from "./index.js";

describe("createDocxHeadingResolver", () => {
  test("respects explicit bodyText outlineLevel over inherited Heading style", () => {
    const styles: Style[] = [
      {
        styleId: "Heading1",
        type: "paragraph",
        name: "Heading 1",
        pPr: { outlineLevel: headingOutlineLevel(0) },
      },
      {
        styleId: "DemotedBody",
        type: "paragraph",
        basedOn: "Heading1",
        pPr: { outlineLevel: BODY_TEXT_OUTLINE_LEVEL },
      },
    ];
    const resolve = createDocxHeadingResolver(styles);

    const directOverride: FolioParagraph = {
      type: "paragraph",
      formatting: {
        styleId: "Heading1",
        outlineLevel: BODY_TEXT_OUTLINE_LEVEL,
      },
      content: [],
    };
    const styleOverride: FolioParagraph = {
      type: "paragraph",
      formatting: { styleId: "DemotedBody" },
      content: [],
    };
    const normalHeading: FolioParagraph = {
      type: "paragraph",
      formatting: { styleId: "Heading1" },
      content: [],
    };

    expect(resolve(directOverride)).toEqual({ kind: "explicit-body-text" });
    expect(resolve(styleOverride)).toEqual({ kind: "explicit-body-text" });
    expect(resolve(normalHeading)).toEqual({ kind: "heading", level: 1 });
  });

  test("terminates cleanly on cyclic basedOn style chains", () => {
    const styles: Style[] = [
      { styleId: "A", type: "paragraph", basedOn: "B" },
      { styleId: "B", type: "paragraph", basedOn: "A" },
    ];
    const resolve = createDocxHeadingResolver(styles);
    const paragraph: FolioParagraph = {
      type: "paragraph",
      formatting: { styleId: "A" },
      content: [],
    };
    expect(resolve(paragraph)).toEqual({ kind: "none" });
  });
});

describe("inferImplicitLegalHeadingLevel", () => {
  test("recognizes multilingual division and provision headings including Arabic-Indic digits and bold footnote refs", () => {
    const paragraph: FolioParagraph = {
      type: "paragraph",
      content: [
        {
          type: "run",
          formatting: { bold: true },
          content: [
            { type: "text", text: "§ 51 Duty of care" },
            { type: "footnoteRef", id: 1 },
          ],
        },
      ],
    };
    const inlines = extractDocxParagraphInlines(
      paragraph,
      [],
      new Map([["fn:1", "1"]]),
    );
    expect(
      inferImplicitLegalHeadingLevel(inlines, "§ 51 Duty of care[1]"),
    ).toBe(2);
    expect(
      inferImplicitLegalHeadingLevel(
        [
          {
            type: "bold",
            children: [{ type: "text", text: "الفصل ١ الأحكام" }],
          },
        ],
        "الفصل ١ الأحكام",
      ),
    ).toBe(1);
    expect(
      inferImplicitLegalHeadingLevel(
        [
          {
            type: "bold",
            children: [{ type: "text", text: "المادة ١٢ النطاق" }],
          },
        ],
        "المادة ١٢ النطاق",
      ),
    ).toBe(2);
    expect(
      inferImplicitLegalHeadingLevel(
        [
          {
            type: "bold",
            children: [{ type: "text", text: "§ 51 Duty of care;" }],
          },
        ],
        "§ 51 Duty of care;",
      ),
    ).toBeNull();
  });

  test("recognizes short H1-H6 paragraph heading styles and standalone provision headings", () => {
    const styles: Style[] = [
      { styleId: "H5-center", type: "paragraph", name: "H5-center" },
      { styleId: "H2rightChar", type: "character", name: "H2_right Char" },
    ];
    const resolve = createDocxHeadingResolver(styles);
    expect(
      resolve({
        type: "paragraph",
        formatting: { styleId: "H5-center" },
        content: [],
      }),
    ).toEqual({ kind: "heading", level: 5 });
    expect(
      resolve({
        type: "paragraph",
        formatting: { styleId: "H2rightChar" },
        content: [],
      }),
    ).toEqual({ kind: "none" });

    expect(isLegalProvisionHeadingText("§ 655")).toBe(true);
    expect(isLegalProvisionHeadingText("Art. 12 Scope")).toBe(true);
    expect(isLegalProvisionHeadingText("§ 655, § 687, § 857")).toBe(false);
    expect(isLegalProvisionHeadingText("§ 2 odst. 3, § 6 odst. 2")).toBe(false);
  });
});

test("a hyperlink retains the displayed result of a field in reading order", () => {
  const paragraph: FolioParagraph = {
    type: "paragraph",
    content: [
      {
        type: "hyperlink",
        href: "https://example.org/contents",
        children: [
          { type: "run", content: [{ type: "text", text: "Introduction " }] },
          {
            type: "complexField",
            instruction: "PAGEREF intro",
            fieldType: "PAGEREF",
            fieldCode: [],
            fieldResult: [
              { type: "run", content: [{ type: "text", text: "12" }] },
            ],
          },
        ],
      },
    ],
  };
  expect(extractDocxParagraphInlines(paragraph, [], new Map())).toEqual([
    {
      type: "link",
      href: "https://example.org/contents",
      children: [
        { type: "text", text: "Introduction " },
        { type: "text", text: "12" },
      ],
    },
  ]);
});
