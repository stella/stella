import * as slimdom from "slimdom";

import {
  MAX_BLOCK_NESTING,
  scanBlockDirectives,
} from "@stll/docx-engine/block-directives";
import { MAX_INLINE_NESTING } from "@stll/docx-engine/inline-conditions";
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
import { LARGE_DOCUMENT_WEIGHT } from "@/api/lib/templates/fill-request-time";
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
): { loop: Loop; rowsRead: number } => {
  const times = timesIn(loops);
  const owner = loops.findLast((loop) => path.startsWith(`${loop.alias}.`));
  if (owner !== undefined) {
    const inRow = path.slice(owner.alias.length + 1);
    const rows = owner.rows.flatMap((row) => {
      const nested = isRecord(row) ? resolvePath(inRow, row) : undefined;
      return isUnknownArray(nested) ? nested : [];
    });
    return {
      loop: {
        alias,
        rows,
        times: (times * rows.length) / Math.max(1, owner.rows.length),
      },
      rowsRead: owner.rows.length + rows.length,
    };
  }
  const found = resolvePath(path, values);
  // Rows the fill has no values for are counted once.
  const rows: readonly unknown[] = isUnknownArray(found) ? found : [undefined];
  return {
    loop: { alias, rows, times: times * rows.length },
    rowsRead: 0,
  };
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

/**
 * What was weighed so far. A fill is weighed before any of its time limits
 * runs, so the weighing ends where it can no longer change what is reserved.
 */
type Scale = {
  weight: number;
  /** Characters and rows read, which weigh nothing in a loop without rows. */
  read: number;
  /** Loops nest deeper than a rendering resolves them. */
  tooDeep: boolean;
};

const isFull = ({ weight, read, tooDeep }: Scale) =>
  tooDeep || weight >= LARGE_DOCUMENT_WEIGHT || read >= LARGE_DOCUMENT_WEIGHT;

type WeighOptions = {
  scale: Scale;
  paragraphs: readonly Paragraph[];
  values: Record<string, unknown>;
  clauses: Clauses;
  /** The loops around the paragraphs: a clause's slot can stand in some. */
  around: readonly Loop[];
};

const weighParagraphs = ({
  scale,
  paragraphs,
  values,
  clauses,
  around,
}: WeighOptions): void => {
  const enter = (
    loops: Loop[],
    opener: { alias: string; path: string },
    maxLoops: number,
  ) => {
    if (loops.length >= maxLoops) {
      scale.tooDeep = true;
      return;
    }
    const { loop, rowsRead } = openLoop(opener, loops, values);
    scale.read += rowsRead;
    loops.push(loop);
  };
  const blocks = [...around];
  for (const { text, directive } of paragraphs) {
    if (isFull(scale)) {
      return;
    }
    scale.read += text.length + 1;
    if (directive?.kind === "for") {
      enter(
        blocks,
        { alias: directive.alias ?? "", path: directive.expression },
        around.length + MAX_BLOCK_NESTING,
      );
      continue;
    }
    if (directive?.kind === "endfor") {
      if (blocks.length > around.length) {
        blocks.pop();
      }
      continue;
    }
    scale.weight += PARAGRAPH_WEIGHT * timesIn(blocks);
    // Loops inside the paragraph repeat the text between their markers.
    const loops = [...blocks];
    let weighed = 0;
    for (const { start, end, meta } of scanMarkers(text)) {
      if (isFull(scale)) {
        return;
      }
      scale.weight += (start - weighed) * timesIn(loops);
      weighed = end;
      if (meta.kind === "for") {
        enter(loops, meta, blocks.length + MAX_INLINE_NESTING);
        continue;
      }
      if (meta.kind === "endfor") {
        if (loops.length > blocks.length) {
          loops.pop();
        }
        continue;
      }
      scale.weight += (end - start) * timesIn(loops);
      const clause =
        meta.kind === "clause"
          ? clauses.get(clauseSlotKey(meta.name, meta.version))
          : undefined;
      if (clause !== undefined) {
        weighParagraphs({
          scale,
          paragraphs: clause,
          values,
          clauses: NO_CLAUSES,
          around: loops,
        });
      }
    }
    scale.weight += (text.length - weighed) * timesIn(loops);
  }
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
 * counted. The result is at most {@link LARGE_DOCUMENT_WEIGHT}, which is also
 * what a template that takes too long to weigh weighs.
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
  const scale: Scale = {
    weight:
      JSON.stringify(values).length +
      file.bytes.byteLength / BYTES_PER_CHARACTER,
    read: 0,
    tooDeep: false,
  };
  const zip = await loadDocx(Buffer.from(file.bytes));
  for (const path of await templateContentPartPaths(zip)) {
    if (isFull(scale)) {
      break;
    }
    const root = slimdom.parseXmlDocument(
      (await zip.entry(path)?.text()) ?? "<empty/>",
    ).documentElement;
    if (root !== null) {
      weighParagraphs({
        scale,
        paragraphs: paragraphsOf(root),
        values,
        clauses,
        around: [],
      });
    }
  }
  return isFull(scale) ? LARGE_DOCUMENT_WEIGHT : scale.weight;
};
