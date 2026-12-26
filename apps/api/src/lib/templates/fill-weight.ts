import * as slimdom from "slimdom";

import { scanBlockDirectives } from "@stll/docx-engine/block-directives";
import {
  paragraphText,
  templateContentPartPaths,
  W_NS,
} from "@stll/docx-engine/ooxml";
import {
  clauseSlotKey,
  clauseSlotPattern,
  resolvePath,
} from "@stll/template-conditions";

import type { ClauseBody } from "@/api/lib/clauses/types";
import { loadDocx } from "@/api/lib/docx-archive";
import type { ScannedFile } from "@/api/lib/file-scan/scanned-file";
import { isRecord, isUnknownArray } from "@/api/lib/type-guards";

/** What a paragraph weighs beside its text, in characters. */
const PARAGRAPH_WEIGHT = 100;

const CLAUSE_SLOT_RE = clauseSlotPattern();

const weightOf = (text: string) => PARAGRAPH_WEIGHT + text.length;

/** A `{% for %}` around a paragraph: its rows, and how often its body renders. */
type Loop = { alias: string; rows: readonly unknown[]; times: number };

const openLoop = (
  { alias, path }: { alias: string; path: string },
  loops: readonly Loop[],
  values: Record<string, unknown>,
): Loop => {
  const outer = loops.at(-1);
  const times = outer?.times ?? 1;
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

type FillWeightOptions = {
  file: ScannedFile;
  values: Record<string, unknown>;
  bodies: Readonly<Record<string, ClauseBody>>;
};

/**
 * How much document a fill builds, in characters, read before its AI texts
 * are written: the template's paragraphs and linked clauses, once per row of
 * the loops around them, and the values. Both sides of a condition count, as
 * the fill may still decide it.
 */
export const fillWeight = async ({
  file,
  values,
  bodies,
}: FillWeightOptions): Promise<number> => {
  const clauseWeights = new Map(
    Object.entries(bodies).map(([key, body]) => [
      key,
      body.reduce((sum, { text }) => sum + weightOf(text), 0),
    ]),
  );
  let weight = JSON.stringify(values).length;
  const zip = await loadDocx(Buffer.from(file.bytes));
  for (const path of await templateContentPartPaths(zip)) {
    const root = slimdom.parseXmlDocument(
      (await zip.entry(path)?.text()) ?? "<empty/>",
    ).documentElement;
    if (root === null) {
      continue;
    }
    const directives = new Map(
      scanBlockDirectives(root).map((directive) => [
        directive.paragraphIndex,
        directive,
      ]),
    );
    const loops: Loop[] = [];
    for (const [index, paragraph] of root
      .getElementsByTagNameNS(W_NS, "p")
      .entries()) {
      const directive = directives.get(index);
      if (directive?.kind === "for") {
        loops.push(
          openLoop(
            { alias: directive.alias ?? "", path: directive.expression },
            loops,
            values,
          ),
        );
        continue;
      }
      if (directive?.kind === "endfor") {
        loops.pop();
        continue;
      }
      const text = paragraphText(paragraph);
      let rendered = weightOf(text);
      for (const { groups } of text.matchAll(CLAUSE_SLOT_RE)) {
        const name = groups?.["name"];
        if (name !== undefined) {
          rendered +=
            clauseWeights.get(
              clauseSlotKey(name, groups?.["modifier"] || undefined),
            ) ?? 0;
        }
      }
      weight += rendered * (loops.at(-1)?.times ?? 1);
    }
  }
  return weight;
};
