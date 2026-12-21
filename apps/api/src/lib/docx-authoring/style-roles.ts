import { headingLevelOf, type OutlineLevel } from "@stll/docx-core/model";
import type { DocumentStyleSet } from "@stll/folio-core/server";

type StyleDefinition = DocumentStyleSet["styles"]["styles"][number];
type ParagraphFormatting = NonNullable<StyleDefinition["pPr"]>;
type NumberingDefinitions = NonNullable<DocumentStyleSet["numbering"]>;
type AbstractNumbering = NumberingDefinitions["abstractNums"][number];

const ROLE_STYLE_IDS = {
  title: ["Title"],
  level1: ["ClauseHeading1", "Heading1"],
  level2: ["ClauseParagraph1", "Heading2"],
  level3: ["ClauseParagraph2", "Heading3"],
} as const;
const CREATED_ROLE_STYLE_IDS = {
  title: "Title",
  level1: "Heading1",
  level2: "Heading2",
  level3: "Heading3",
} as const;

export type RoleStyles = {
  body: StyleDefinition;
  title: StyleDefinition;
  level1: StyleDefinition;
  level2: StyleDefinition;
  level3: StyleDefinition;
};

export const ensureRoleStyles = (styleSet: DocumentStyleSet): RoleStyles => {
  const body = findBodyStyle(styleSet);
  return {
    body,
    title: findOrCreateRoleStyle(styleSet, "title", body.styleId),
    level1: findOrCreateRoleStyle(styleSet, "level1", body.styleId),
    level2: findOrCreateRoleStyle(styleSet, "level2", body.styleId),
    level3: findOrCreateRoleStyle(styleSet, "level3", body.styleId),
  };
};

const findBodyStyle = (styleSet: DocumentStyleSet): StyleDefinition => {
  const styles = styleSet.styles.styles;
  const initial = styles.find(
    (style) =>
      style.type === "paragraph" &&
      style.styleId === styleSet.initialParagraphStyleId,
  );
  if (initial) {
    return initial;
  }
  const defaultParagraph = styles.find(
    (style) => style.type === "paragraph" && style.default,
  );
  if (defaultParagraph) {
    styleSet.initialParagraphStyleId = defaultParagraph.styleId;
    return defaultParagraph;
  }

  const body = {
    styleId: "BodyText",
    type: "paragraph",
    name: "Body Text",
    default: true,
    qFormat: true,
  } satisfies StyleDefinition;
  styles.push(body);
  styleSet.initialParagraphStyleId = body.styleId;
  return body;
};

type Role = keyof typeof ROLE_STYLE_IDS;

const findOrCreateRoleStyle = (
  styleSet: DocumentStyleSet,
  role: Role,
  bodyStyleId: string,
): StyleDefinition => {
  const styles = styleSet.styles.styles;
  for (const styleId of ROLE_STYLE_IDS[role]) {
    const style = styles.find(
      (candidate) =>
        candidate.type === "paragraph" && candidate.styleId === styleId,
    );
    if (style) {
      return style;
    }
  }

  const outlineLevels = {
    title: null,
    level1: { kind: "heading", level: 0 },
    level2: { kind: "heading", level: 1 },
    level3: { kind: "heading", level: 2 },
  } as const satisfies Record<Role, OutlineLevel | null>;
  const outlineLevel = outlineLevels[role];
  if (outlineLevel !== null) {
    const outlined = styles.find(
      (style) =>
        style.type === "paragraph" &&
        headingLevelOf(style.pPr?.outlineLevel) === outlineLevel.level,
    );
    if (outlined) {
      return outlined;
    }
  }

  const styleId = CREATED_ROLE_STYLE_IDS[role];
  const headingNumbers = {
    level1: 1,
    level2: 2,
    level3: 3,
  } as const;
  const name = role === "title" ? "Title" : `Heading ${headingNumbers[role]}`;
  const pPr: ParagraphFormatting =
    outlineLevel === null
      ? { keepNext: true }
      : { keepNext: true, outlineLevel };
  const style = {
    styleId,
    type: "paragraph",
    name,
    basedOn: bodyStyleId,
    next: bodyStyleId,
    qFormat: true,
    pPr,
  } satisfies StyleDefinition;
  styles.push(style);
  return style;
};

type NumberingContent = Pick<
  AbstractNumbering,
  "levels" | "multiLevelType" | "name"
>;

/** Add an independent sequence without changing any paragraph style or existing instance. */
export const appendNumbering = (
  numbering: NumberingDefinitions,
  content: NumberingContent,
) => {
  let abstractNumId = 0;
  for (const item of numbering.abstractNums) {
    abstractNumId = Math.max(abstractNumId, item.abstractNumId + 1);
  }
  let numId = 1;
  for (const item of numbering.nums) {
    numId = Math.max(numId, item.numId + 1);
  }
  const abstract = { ...content, abstractNumId };
  numbering.abstractNums.push(abstract);
  numbering.nums.push({ numId, abstractNumId });
  return { abstract, numId };
};
