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
});
