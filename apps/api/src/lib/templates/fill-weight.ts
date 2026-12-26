import * as slimdom from "slimdom";

import { scanBlockDirectives } from "@stll/docx-engine/block-directives";
import {
  paragraphText,
  templateContentPartPaths,
  W_NS,
} from "@stll/docx-engine/ooxml";
import { normalizeRowBlockMarkers } from "@stll/docx-engine/row-block-markers";
import {
  clauseSlotKey,
  resolvePath,
  scanMarkers,
} from "@stll/template-conditions";

import { clauseDirectiveContainer } from "@/api/lib/clauses/clause-directives";
import type { ClauseBody } from "@/api/lib/clauses/types";
import { loadDocx } from "@/api/lib/docx-archive";
import type { ScannedFile } from "@/api/lib/file-scan/scanned-file";
import { isRecord, isUnknownArray } from "@/api/lib/type-guards";

/** What a paragraph weighs beside its text, in characters. */
const PARAGRAPH_WEIGHT = 100;

/**
 * Bytes of the file that take as long as one character: photos of 17.5 MB
 * took 1 s to build and, on half a processor core, 2 s to convert.
 */
export const BYTES_PER_CHARACTER = 70;

/** A `{% for %}` around a paragraph: its rows, and how often its body renders. */
type Loop = { alias: string; rows: readonly unknown[]; times: number };

const timesIn = (loops: readonly Loop[]) => loops.at(-1)?.times ?? 1;

const openLoop = (
  { alias, path }: { alias: string; path: string },
  loops: readonly Loop[],
  values: Record<string, unknown>,
): Loop => {
  const times = timesIn(loops);
  const owner = loops.findLast((loop) => path.startsWith(`${loop.alias}.`));
  if (owner !== undefined) {
    const inRow = path.slice(owner.alias.length + 1);
    const rows = owner.rows.flatMap((row) => {
      const nested = isRecord(row) ? resolvePath(inRow, row) : undefined;
      return isUnknownArray(nested) ? nested : [];
    });
    return {
      alias,
      rows,
      times: (times * rows.length) / Math.max(1, owner.rows.length),
    };
  }
  const found = resolvePath(path, values);
  // Rows the fill has no values for are counted once.
  const rows: readonly unknown[] = isUnknownArray(found) ? found : [undefined];
  return { alias, rows, times: times * rows.length };
};

type Paragraph = {
  text: string;
  directive: ReturnType<typeof scanBlockDirectives>[number] | undefined;
};

/** The paragraphs of a part or a clause, as its rendering reads them. */
const paragraphsOf = (container: slimdom.Element): Paragraph[] => {
  normalizeRowBlockMarkers(container);
  const directives = new Map(
    scanBlockDirectives(container).map((directive) => [
      directive.paragraphIndex,
      directive,
    ]),
  );
  return container
    .getElementsByTagNameNS(W_NS, "p")
    .map((paragraph, index) => ({
      text: paragraphText(paragraph),
      directive: directives.get(index),
    }));
};

type Clauses = ReadonlyMap<string, readonly Paragraph[]>;

const NO_CLAUSES: Clauses = new Map();

type RenderedWeightOptions = {
  paragraphs: readonly Paragraph[];
  values: Record<string, unknown>;
  clauses: Clauses;
  /** The loops around the paragraphs: a clause's slot can stand in some. */
  around: readonly Loop[];
};

const renderedWeight = ({
  paragraphs,
  values,
  clauses,
  around,
}: RenderedWeightOptions): number => {
  let weight = 0;
  const blocks = [...around];
  for (const { text, directive } of paragraphs) {
    if (directive?.kind === "for") {
      blocks.push(
        openLoop(
          { alias: directive.alias ?? "", path: directive.expression },
          blocks,
          values,
        ),
      );
      continue;
    }
    if (directive?.kind === "endfor") {
      blocks.pop();
      continue;
    }
    weight += PARAGRAPH_WEIGHT * timesIn(blocks);
    // Loops inside the paragraph repeat the text between their markers.
    const loops = [...blocks];
    let read = 0;
    for (const { start, end, meta } of scanMarkers(text)) {
      weight += (start - read) * timesIn(loops);
      read = end;
      if (meta.kind === "for") {
        loops.push(openLoop(meta, loops, values));
        continue;
      }
      if (meta.kind === "endfor") {
        if (loops.length > blocks.length) {
          loops.pop();
        }
        continue;
      }
      weight += (end - start) * timesIn(loops);
      const clause =
        meta.kind === "clause"
          ? clauses.get(clauseSlotKey(meta.name, meta.version))
          : undefined;
      if (clause !== undefined) {
        weight += renderedWeight({
          paragraphs: clause,
          values,
          clauses: NO_CLAUSES,
          around: loops,
        });
      }
    }
    weight += (text.length - read) * timesIn(loops);
  }
  return weight;
};

type FillWeightOptions = {
  file: ScannedFile;
  values: Record<string, unknown>;
  bodies: Readonly<Record<string, ClauseBody>>;
};

/**
 * How much document a fill builds, in characters, read before its AI texts
 * are written: the template's paragraphs and linked clauses, once per row of
 * the loops around them, the values, and the file itself, whose size is that
 * of its images. Both sides of a condition count, as the fill may still
 * decide it. The letterhead is read with the finished document and is not
 * counted.
 */
export const fillWeight = async ({
  file,
  values,
  bodies,
}: FillWeightOptions): Promise<number> => {
  const clauses: Clauses = new Map(
    Object.entries(bodies).map(([key, body]) => [
      key,
      paragraphsOf(clauseDirectiveContainer(body)),
    ]),
  );
  let weight =
    JSON.stringify(values).length + file.bytes.byteLength / BYTES_PER_CHARACTER;
  const zip = await loadDocx(Buffer.from(file.bytes));
  for (const path of await templateContentPartPaths(zip)) {
    const root = slimdom.parseXmlDocument(
      (await zip.entry(path)?.text()) ?? "<empty/>",
    ).documentElement;
    if (root !== null) {
      weight += renderedWeight({
        paragraphs: paragraphsOf(root),
        values,
        clauses,
        around: [],
      });
    }
  }
  return weight;
};
