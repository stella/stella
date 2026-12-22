import type { DocumentStarter } from "@stll/api-contract/document-design";
import {
  BODY_TEXT_OUTLINE_LEVEL,
  DEFAULT_TAB_STOP_TWIPS,
  NO_PARAGRAPH_NUMBERING,
  paragraphNumberingReference,
  paragraphNumberingReferenceId,
  resolveNumberingLevel,
} from "@stll/docx-core/model";
import {
  createEmptyDocument,
  createTableOfContentsField,
  type DocumentPreset,
  type DocumentStyleSet,
  paragraph,
} from "@stll/folio-core/server";

import {
  appendNumbering,
  ensureRoleStyles,
  type RoleStyles,
} from "./style-roles";

type Lists = NonNullable<DocumentStyleSet["numbering"]>;

const headingSequence = (numbering: Lists, roles: RoleStyles) => {
  const numId = paragraphNumberingReferenceId(roles.level1.pPr?.numPr);
  if (
    numId !== undefined &&
    [0, 1].every((ilvl) => {
      const resolved = resolveNumberingLevel(numbering, numId, ilvl);
      return (
        resolved.kind === "level" &&
        resolved.level.numFmt !== "none" &&
        resolved.level.numFmt !== "bullet" &&
        !resolved.level.lvlTextNull &&
        resolved.level.lvlText.includes(`%${ilvl + 1}`)
      );
    })
  ) {
    return numId;
  }
  // An unnumbered style set stays unnumbered outside the requested outline.
  return appendNumbering(numbering, {
    multiLevelType: "multilevel",
    levels: [
      { ilvl: 0, start: 1, numFmt: "decimal", lvlText: "%1", suffix: "space" },
      {
        ilvl: 1,
        start: 1,
        numFmt: "decimal",
        lvlText: "%1.%2",
        suffix: "space",
      },
    ],
  }).numId;
};

type DocumentStarterOptions = {
  preset: DocumentPreset;
  starter: DocumentStarter;
};

export const createDocumentStarter = ({
  preset: source,
  starter,
}: DocumentStarterOptions) => {
  // Role resolution may supply absent styles. Never change a saved preset.
  const preset = structuredClone(source);
  const roles = ensureRoleStyles(preset.styleSet);
  const doc = createEmptyDocument({ preset });
  const blocks = doc.package.document.content;
  blocks.length = 0;
  const roleOr = (styleId: string, fallback: string) =>
    preset.styleSet.styles.styles.some(
      (style) => style.type === "paragraph" && style.styleId === styleId,
    )
      ? styleId
      : fallback;
  const unnumbered = {
    numPr: NO_PARAGRAPH_NUMBERING,
    outlineLevel: BODY_TEXT_OUTLINE_LEVEL,
  };
  const prose = { ...unnumbered, styleId: roles.body.styleId };
  const { cover, contents, body, annex } = starter;
  if (cover) {
    blocks.push(
      paragraph(cover.title, {
        ...unnumbered,
        styleId: roles.title.styleId,
        keepNext: cover.subtitle !== undefined,
      }),
    );
    if (cover.subtitle !== undefined) {
      blocks.push(
        paragraph(cover.subtitle, {
          ...unnumbered,
          styleId: roleOr("Subtitle", roles.body.styleId),
          keepNext: false,
        }),
      );
    }
  }
  if (contents) {
    blocks.push(
      paragraph(contents.heading, {
        ...unnumbered,
        styleId: roleOr("TOCHeading", roles.title.styleId),
        pageBreakBefore: blocks.length > 0,
        keepNext: true,
      }),
    );
    blocks.push(
      createTableOfContentsField({
        levels: { from: 1, to: 2 },
        placeholderText: contents.placeholder,
      }),
    );
    doc.package.settings ??= { defaultTabStop: DEFAULT_TAB_STOP_TWIPS };
    doc.package.settings.updateFields = true;
  }
  if (body) {
    doc.package.numbering ??= { abstractNums: [], nums: [] };
    const numId = headingSequence(doc.package.numbering, roles);
    blocks.push(
      paragraph(body.heading, {
        styleId: roles.level1.styleId,
        numPr: paragraphNumberingReference({ numId, ilvl: 0 }),
        outlineLevel: { kind: "heading", level: 0 },
        keepNext: true,
        pageBreakBefore: blocks.length > 0,
      }),
      paragraph(body.subheading, {
        styleId: roles.level2.styleId,
        numPr: paragraphNumberingReference({ numId, ilvl: 1 }),
        outlineLevel: { kind: "heading", level: 1 },
        keepNext: true,
      }),
      paragraph(body.paragraph, prose),
    );
    if (body.kind === "agreement") {
      blocks.push(
        paragraph(body.signature, {
          ...prose,
          styleId: roleOr("Signature", roles.body.styleId),
        }),
      );
    }
  }
  if (annex) {
    doc.package.numbering ??= { abstractNums: [], nums: [] };
    const { numId } = appendNumbering(doc.package.numbering, {
      multiLevelType: "singleLevel",
      levels: [
        {
          ilvl: 0,
          start: 1,
          numFmt: "upperLetter",
          lvlText: `${annex.label} %1`,
          suffix: "space",
        },
      ],
    });
    blocks.push(
      paragraph(annex.heading, {
        styleId: roleOr("ScheduleHeading", roles.level1.styleId),
        pageBreakBefore: blocks.length > 0,
        keepNext: true,
        outlineLevel: { kind: "heading", level: 0 },
        numPr: paragraphNumberingReference({ numId, ilvl: 0 }),
      }),
      paragraph(annex.paragraph, prose),
    );
  }
  return doc;
};
