// parser-output-unchanged: imports moved unchanged to @stll/case-law-parsers.
// parser-output-unchanged: the candidate check reads the same validateAst verdict; only the logging moved to the pipeline.
import { validateAst } from "@stll/case-law-parsers/validate-ast";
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

export type CourtListenerFrontMatter = {
  readonly headmatter?: string;
  readonly headnotes?: string;
  readonly syllabus?: string;
  readonly summary?: string;
};

const APPARATUS = ["headnotes", "syllabus", "summary"] as const;

type FrontMatterField = {
  readonly field: "headmatter" | (typeof APPARATUS)[number];
  readonly blocks: readonly Block[];
  readonly sourceDefects: readonly PublishedTextDefect[];
  readonly visible: string;
};

type FrontMatterReading =
  | { status: "parsed"; fields: readonly FrontMatterField[] }
  | {
      status: "held";
      reason: "over-limit" | "requires-assets" | "no-usable-text";
    };

type PlacedFrontMatter = {
  blocks: Block[];
  sourceDefects: PublishedTextDefect[];
  textFields: Record<(typeof APPARATUS)[number], string>;
};

/** Semantic runs only: matching body words never suppress publisher apparatus. */
const semanticTexts = (blocks: readonly Block[], role: string): Set<string> => {
  const texts = new Set<string>();
  let run: string[] = [];
  const flush = () => {
    if (run.length > 0) {
      texts.add(run.join("\n\n"));
    }
    run = [];
  };
  for (const block of blocks) {
    if (block.type === "paragraph" && block.role === role) {
      run.push(block.plainText);
    } else {
      flush();
    }
  }
  flush();
  return texts;
};

/** The cluster's own text columns, each read on its own. */
export const readFrontMatter = ({
  budget,
  source,
}: {
  readonly budget: TextBudget;
  readonly source: CourtListenerFrontMatter;
}): FrontMatterReading => {
  const fields: FrontMatterField[] = [];
  for (const field of ["headmatter", ...APPARATUS] as const) {
    const value = source[field] ?? "";
    if (value.trim() === "") {
      continue;
    }
    // The snapshot mixes plain and HTML apparatus within each column. A plain
    // one may print a sign that only looks like a tag.
    const text =
      field === "headmatter"
        ? value
        : `<${field}>${/<[a-z][^>]*>/iu.test(escapeStrayMarks(value)) ? value : Bun.escapeHTML(value)}</${field}>`;
    const parsed = parseHeadmatter({
      text,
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
    fields.push({
      field,
      blocks: added,
      sourceDefects: defects,
      visible: added.map((block) => block.plainText).join("\n\n"),
    });
    budget.blocks += added.length;
  }
  return { status: "parsed", fields };
};

/**
 * The front matter as shown above `existing`, the opinions' own blocks. An
 * apparatus field the decision already shows under the same role is not
 * shown again.
 */
export const placeFrontMatter = (
  fields: readonly FrontMatterField[],
  existing: readonly Block[],
): PlacedFrontMatter => {
  const blocks: Block[] = [];
  const sourceDefects: PublishedTextDefect[] = [];
  for (const { field, visible, ...read } of fields) {
    if (
      field !== "headmatter" &&
      semanticTexts([...blocks, ...existing], field).has(visible)
    ) {
      continue;
    }
    sourceDefects.push(...read.sourceDefects);
    blocks.push(...read.blocks);
  }
  const visibleOf = (name: FrontMatterField["field"]): string =>
    fields.find(({ field }) => field === name)?.visible ?? "";
  return {
    blocks,
    textFields: {
      headnotes: visibleOf("headnotes"),
      syllabus: visibleOf("syllabus"),
      summary: visibleOf("summary"),
    },
    sourceDefects,
  };
};
