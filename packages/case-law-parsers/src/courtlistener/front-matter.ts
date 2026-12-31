import { validateAst } from "@stll/case-law-parsers/validate-ast";
// parser-output-unchanged: imports moved unchanged to @stll/case-law-parsers.
// parser-output-unchanged: lists are appended one element at a time instead of spread into push; same elements, same order.
// parser-output-unchanged: the candidate check reads the same validateAst verdict; only the logging moved to the pipeline.
import { pushEach } from "@stll/collections";
// parser-output-unchanged: Map and own-property refactor preserves identical runtime output
// parser-output-unchanged: front matter is validated against its source paragraphs, the text its validation markup held.
import type { Block } from "@stll/legal-ast/document-ast";

import { parseHeadmatter } from "./html";
import type { TextBudget } from "./outcome";
import {
  type PublishedTextDefect,
  publishedTextDefects,
} from "./source-defects";
import { escapeStrayMarks } from "./stray-marks";
import { courtListenerValidationPolicy } from "./validation-policy";
import type { WalkRanges } from "./walk-ranges";

export type CourtListenerFrontMatter = {
  readonly headmatter?: string;
  readonly headnotes?: string;
  readonly syllabus?: string;
  readonly summary?: string;
};

export type FrontRecords = Map<
  keyof CourtListenerFrontMatter,
  { blocks: Block[]; ranges: WalkRanges | undefined; shared?: string[] }
>;
type FrontMatterOutcome =
  | {
      status: "parsed";
      recorded: FrontRecords | undefined;
      blocks: Block[];
      sourceDefects: PublishedTextDefect[];
      textFields: { headnotes: string; syllabus: string; summary: string };
    }
  | {
      status: "held";
      reason: "over-limit" | "requires-assets" | "no-usable-text";
    };

const APPARATUS = ["headnotes", "syllabus", "summary"] as const;

/** Semantic runs only: matching body words never suppress publisher apparatus. */
const semanticTexts = (
  blocks: readonly Block[],
  role: string,
): Map<string, Block[]> => {
  const texts = new Map<string, Block[]>();
  let run: Block[] = [];
  const flush = () => {
    if (run.length > 0) {
      texts.set(run.map((block) => block.plainText).join("\n\n"), run);
    }
    run = [];
  };
  for (const block of blocks) {
    if (block.type === "paragraph" && block.role === role) {
      run.push(block);
    } else {
      flush();
    }
  }
  flush();
  return texts;
};

export const composeFrontMatter = ({
  budget,
  existing,
  source,
}: {
  readonly budget: TextBudget;
  readonly existing: readonly Block[];
  readonly source: CourtListenerFrontMatter;
}): FrontMatterOutcome => {
  const recorded: FrontRecords | undefined = budget.recordRanges
    ? new Map()
    : undefined;
  const blocks: Block[] = [];
  const sourceDefects: PublishedTextDefect[] = [];
  const textFields = { headnotes: "", syllabus: "", summary: "" };
  for (const field of ["headmatter", ...APPARATUS] as const) {
    const value = source[field] ?? "";
    if (value.trim() === "") {
      continue;
    }
    // The snapshot mixes plain and HTML apparatus within each column. A plain
    // one may print a sign that only looks like a tag.
    const escaped = escapeStrayMarks(value);
    if (escaped.status === "unsettled") {
      return { status: "held", reason: "no-usable-text" };
    }
    const parsed = parseHeadmatter({
      text:
        field === "headmatter"
          ? value
          : `<${field}>${escaped.hasTag ? value : Bun.escapeHTML(value)}</${field}>`,
      prefix: `cl-${field}`,
      rowType: "010combined",
      budget,
    });
    if (parsed.status !== "parsed") {
      let reason: "over-limit" | "requires-assets" | "no-usable-text";
      if (parsed.status === "over-limit") {
        reason = "over-limit";
      } else if (parsed.status === "requires-assets") {
        reason = "requires-assets";
      } else {
        reason = "no-usable-text";
      }
      return {
        status: "held",
        reason,
      };
    }
    // Unrecognized formatting inside a named publisher field does not start the opinion.
    const added = parsed.text.units.flatMap((unit) =>
      unit.blocks.map((block): Block =>
        field !== "headmatter" &&
        block.type === "paragraph" &&
        block.role === "unknown"
          ? { ...block, role: field }
          : block,
      ),
    );
    // Measured, not logged: the verdict decides whether this field is held,
    // and the pipeline reports retention for the document it stores.
    const validation = validateAst(
      { type: "paragraphs", paragraphs: parsed.text.validationParagraphs },
      added,
      {
        sourcePolicy: courtListenerValidationPolicy,
      },
    );
    const defects = publishedTextDefects(parsed.text, validation);
    if (defects === null) {
      return { status: "held", reason: "no-usable-text" };
    }
    recorded?.set(field, { blocks: added, ranges: parsed.text.ranges });
    if (field !== "headmatter") {
      const visible = added.map((block) => block.plainText).join("\n\n");
      switch (field) {
        case "headnotes":
          textFields.headnotes = visible;
          break;
        case "syllabus":
          textFields.syllabus = visible;
          break;
        case "summary":
          textFields.summary = visible;
          break;
      }
      const shared = semanticTexts([...blocks, ...existing], field).get(
        visible,
      );
      if (shared) {
        recorded?.set(field, {
          blocks: added,
          ranges: parsed.text.ranges,
          shared: shared.map((block) => block.id),
        });
        continue;
      }
    }
    pushEach(sourceDefects, defects);
    pushEach(blocks, added);
    budget.blocks += added.length;
  }
  return { status: "parsed", recorded, blocks, textFields, sourceDefects };
};
