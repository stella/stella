#!/usr/bin/env bun
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  hasCapitalsClass,
  hasCapitalsDeclaration,
} from "../../../.oxlint-plugins/css-capitals";
import { hasPhysicalProperty } from "../../../.oxlint-plugins/physical-properties";
import { sourceLineNumber } from "../../../scripts/source-line-number.ts";

// oxlint cannot parse `.astro` template class attributes, stylelint does not
// read their `<style>` blocks, and the no-physical-properties oxlint rule is
// scoped to apps/web / packages/ui / packages/folio `.tsx`. This scans the
// landing's own source for the same physical directional classes (so RTL stays
// correct) and for text set in capitals, reusing each rule's patterns from one
// shared source rather than duplicating them.

const QUOTES = new Set(['"', "'", "`"]);
const CLASS_ATTRIBUTE_PATTERN = /\bclass(?:Name|:list)?\s*=\s*/gu;

export type Finding = { line: number; text: string };

/**
 * The class attribute value starting at `start`: a quoted string, or a brace
 * expression read to its matching close (string literals inside are skipped so
 * a `}` in a class name cannot end the span early).
 */
const readAttributeValue = (
  source: string,
  start: number,
): string | undefined => {
  const opener = source.charAt(start);
  if (QUOTES.has(opener)) {
    const end = source.indexOf(opener, start + 1);
    return end === -1 ? undefined : source.slice(start, end + 1);
  }

  if (opener !== "{") {
    return undefined;
  }

  let depth = 0;
  let quote: string | undefined;
  for (let index = start; index < source.length; index++) {
    const char = source.charAt(index);
    if (quote !== undefined) {
      if (char === "\\") {
        index += 1;
      } else if (char === quote) {
        quote = undefined;
      }
      continue;
    }
    if (QUOTES.has(char)) {
      quote = char;
    } else if (char === "{") {
      depth += 1;
    } else if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        return source.slice(start, index + 1);
      }
    }
  }
  return undefined;
};

const toFindings = (byLine: ReadonlyMap<number, string>): Finding[] =>
  [...byLine]
    .toSorted(([left], [right]) => left - right)
    .map(([line, text]) => ({ line, text: text.trim().slice(0, 90) }));

/**
 * The offending line of each class attribute. Reading the whole value catches
 * the wrapped form a per-line scan structurally cannot see (`class:list={[` on
 * one line, `"ml-2",` on the next, so neither line carries both the attribute
 * and a utility), and leaves the words between the tags alone.
 */
const offendingAttributeLines = (
  source: string,
  offends: (classes: string) => boolean,
): Map<number, string> => {
  const byLine = new Map<number, string>();

  for (const match of source.matchAll(CLASS_ATTRIBUTE_PATTERN)) {
    const start = match.index + match[0].length;
    const value = readAttributeValue(source, start);
    if (value === undefined || !offends(value)) {
      continue;
    }
    const valueLines = value.split("\n");
    const offset = Math.max(
      valueLines.findIndex((line) => offends(line)),
      0,
    );
    byLine.set(
      sourceLineNumber(source, start) + offset,
      valueLines[offset] ?? value,
    );
  }

  return byLine;
};

/**
 * Class attributes, and any line mentioning `class`: a utility can reach an
 * attribute indirectly, through an object property or a variable holding a
 * class string. A physical utility is no word of a sentence, so reading whole
 * lines is safe here.
 */
export const physicalPropertyFindings = (source: string): Finding[] => {
  const byLine = offendingAttributeLines(source, hasPhysicalProperty);
  for (const [index, line] of source.split("\n").entries()) {
    if (line.includes("class") && hasPhysicalProperty(line)) {
      byLine.set(index + 1, line);
    }
  }
  return toFindings(byLine);
};

/**
 * Capitals in a class attribute, a `<style>` block or an inline style. The
 * class is also an English word, so only attribute values are read for it.
 */
export const capitalsFindings = (source: string): Finding[] => {
  const byLine = offendingAttributeLines(source, hasCapitalsClass);
  for (const [index, line] of source.split("\n").entries()) {
    if (hasCapitalsDeclaration(line)) {
      byLine.set(index + 1, line);
    }
  }
  return toFindings(byLine);
};

const CHECKS = [
  {
    findings: physicalPropertyFindings,
    problem: "physical-direction class(es)",
    repair:
      "Use logical equivalents: ml->ms, mr->me, pl->ps, pr->pe, left->start, " +
      "right->end, text-left->text-start, text-right->text-end, " +
      "border-l->border-s, border-r->border-e, rounded-l->rounded-s, " +
      "rounded-r->rounded-e.",
  },
  {
    findings: capitalsFindings,
    problem: "text(s) set in capitals through CSS",
    repair:
      "Keep a small heading's words as written; write a code's capitals in " +
      "its value.",
  },
] as const;

const main = () => {
  const srcDir = fileURLToPath(new URL("../src/", import.meta.url));
  const sources = readdirSync(srcDir, { recursive: true, encoding: "utf-8" })
    .filter((file) => file.endsWith(".astro") || file.endsWith(".tsx"))
    .toSorted()
    .map((file) => ({
      file,
      source: readFileSync(`${srcDir}${file}`, "utf-8"),
    }));

  let violations = 0;
  for (const { findings, problem, repair } of CHECKS) {
    const found = sources.flatMap(({ file, source }) =>
      findings(source).map(
        ({ line, text }) => `  src/${file}:${line}  ${text}`,
      ),
    );
    if (found.length === 0) {
      console.log(`apps/landing: no ${problem}.`);
      continue;
    }
    console.log(found.join("\n"));
    console.error(`\n${found.length} ${problem} in apps/landing. ${repair}`);
    violations += found.length;
  }
  if (violations > 0) {
    process.exit(1);
  }
};

if (import.meta.main) {
  main();
}
