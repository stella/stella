// parser-output-unchanged: only tables carrying role "holding" join the ruling section; existing parsers emit no such table.
// parser-output-unchanged: decision section and metadata types moved to @stll/legal-ast without behavior changes.
// parser-output-unchanged: a section holding the opening formula is the header, as it was when the formula carried the intro role; no other section changes.
// parser-output-unchanged: document-tail callers retain their section behavior; HU explicitly opts into anchored notes
import type { Block } from "@stll/legal-ast/document-ast";
import type {
  DecisionSection,
  DecisionSectionType,
} from "@stll/legal-ast/document-types";

/**
 * Derive a decision's sections from a parsed AST.
 *
 * `segmentDecision` finds section boundaries by matching heading
 * wording ("Odůvodnění", "Uzasadnienie", …), which cannot scale to a
 * court that publishes in 24 languages. Where a parser has already
 * recovered the document's structure, the headings are the boundaries
 * and the section's kind follows from what it contains, so no wording
 * is consulted at all.
 *
 * Sections are cut at level-1 headings, and at the operative part,
 * which courts introduce with a sentence rather than a heading.
 * Deeper headings stay inside their section, as part of its text.
 */
export const sectionsFromAst = (
  blocks: readonly Block[],
  notePlacement: "document-tail" | "paragraph-anchor" = "document-tail",
): DecisionSection[] => {
  const groups: { title: string | null; blocks: Block[] }[] = [];
  let openKind: BlockKind = "body";

  for (const block of blocks) {
    if (block.type === "heading" && block.level === 1) {
      groups.push({ title: block.plainText, blocks: [] });
      openKind = "body";
      continue;
    }

    // The operative part carries no heading of its own: courts
    // introduce it with a sentence ("On those grounds, the Court hereby
    // rules:"), so a heading-only split leaves the ruling buried at the
    // end of whichever section preceded it — for CJEU judgments that is
    // "Costs", which then reads as the section holding the ruling.
    // Notes inherit their anchor's group; apparatus is membership, not a
    // boundary out of a holding or signature region.
    const kind: BlockKind =
      notePlacement === "paragraph-anchor" &&
      (block.type === "paragraph" || block.type === "table") &&
      block.note !== undefined
        ? openKind
        : blockKind(block);
    const current = groups.at(-1);
    if (!current || kind !== openKind) {
      groups.push({ title: null, blocks: [block] });
      openKind = kind;
      continue;
    }
    current.blocks.push(block);
  }

  const sections: DecisionSection[] = [];
  for (const group of groups) {
    const text = group.blocks
      .map((block) => block.plainText.trim())
      .filter((line) => line !== "")
      .join("\n\n");

    if (text === "" && group.title === null) {
      continue;
    }

    sections.push({
      index: sections.length,
      type: sectionType(group.blocks, sections.length, sections.at(-1)?.type),
      title: group.title,
      text,
    });
  }

  return sections;
};

/**
 * Which run of the document a block belongs to. The ruling and the
 * signatures that close it are one run; everything else, including the
 * footnotes that follow, is body.
 */
type BlockKind = "body" | "ruling";

const blockKind = (block: Block): BlockKind =>
  (block.type === "paragraph" &&
    (block.role === "holding" || block.role === "signature")) ||
  (block.type === "table" && block.role === "holding")
    ? "ruling"
    : "body";

/**
 * Classify a section by the roles its paragraphs carry. The roles are
 * positional (see the parser), so this stays language-independent.
 */
const sectionType = (
  blocks: readonly Block[],
  index: number,
  previous: DecisionSectionType | undefined,
): DecisionSectionType => {
  const hasRole = (role: string): boolean =>
    blocks.some(
      (block) =>
        (block.type === "paragraph" || block.type === "table") &&
        block.role === role,
    );

  if (hasRole("holding")) {
    return "ruling";
  }
  if (hasRole("signature")) {
    return "footer";
  }
  // A court that rules before it reasons (Austria, Hungary) prints its
  // reasons after the ruling, and its paragraphs say so.
  const reasons = hasRole("argumentation");
  // Otherwise whatever trails the ruling is the document's tail: footnotes,
  // the language-of-the-case line, and nothing a reader navigates to.
  if (previous === "ruling" && !reasons) {
    return "footer";
  }
  if (index === 0 || hasRole("opening-formula") || hasRole("intro")) {
    return "header";
  }
  return reasons ||
    blocks.some(
      (block) => block.type === "paragraph" && block.number !== undefined,
    )
    ? "argumentation"
    : "unknown";
};
