import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { pushEach } from "@stll/collections";

const OWNER = "packages/case-law-parsers/src/shared-inlines.ts";
const SCANNED_ROOTS = [
  "packages/case-law-parsers/src",
  "packages/legal-ast/src",
] as const;

const REPO_ROOT = path.resolve(import.meta.dir, "../../..");

const collectSourceFiles = (
  directory: string,
  relativePrefix: string,
): { full: string; relative: string }[] => {
  const files: { full: string; relative: string }[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    const relative = `${relativePrefix}/${entry.name}`;
    if (entry.isDirectory()) {
      if (entry.name === "__fixtures__") {
        continue;
      }
      pushEach(files, collectSourceFiles(full, relative));
      continue;
    }
    if (
      entry.name.endsWith(".ts") &&
      !entry.name.endsWith(".test.ts") &&
      !entry.name.endsWith(".d.ts")
    ) {
      files.push({ full, relative });
    }
  }
  return files;
};

const DUPLICATE_DECLARATION =
  /\b(?:const|let|var|function)\s+normalizeInlines\b/u;

const INLINE_FUNCTION_HEADER =
  /\b(?:const|function)\s+(?<name>[A-Za-z_$][\w$]*)\s*(?:=\s*\([^)]*Inline[^)]*\)|\([^)]*Inline[^)]*\))[^{;]*\{/gu;

/** Extract one function's brace-delimited body starting at its opening `{`. */
const extractBraceBody = (source: string, openBrace: number): string => {
  let depth = 0;
  for (let index = openBrace; index < source.length; index += 1) {
    const ch = source.charAt(index);
    if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return source.slice(openBrace, index + 1);
      }
    }
  }
  return source.slice(openBrace);
};

/**
 * Find any single function that collapses whitespace, trims edges with
 * `trimStart`/`trimEnd`, and recursively calls itself on `.children` within
 * its own body — the per-level trimming shape that drops spaces across inline
 * boundaries regardless of function name.
 */
const findRecursiveEdgeTrimmers = (source: string): string[] => {
  const hits: string[] = [];
  for (const match of source.matchAll(INLINE_FUNCTION_HEADER)) {
    const name = match.groups?.["name"];
    if (name === undefined) {
      continue;
    }
    const openBrace = match.index + match[0].length - 1;
    const body = extractBraceBody(source, openBrace);
    const recursesOnChildren = new RegExp(
      `\\b${name}\\s*\\([^)]*\\.children\\b`,
      "u",
    ).test(body);
    const collapsesWhitespace = /\.replace\(\s*\/\\s\+\//u.test(body);
    const trimsEdges = /\.trim(?:Start|End)\(\s*\)/u.test(body);
    if (recursesOnChildren && collapsesWhitespace && trimsEdges) {
      hits.push(name);
    }
  }
  return hits;
};

test("normalizeInlines has one owner and no recursive per-level trimmer exists", () => {
  const duplicateOwners: string[] = [];
  const recursiveTrimmers: string[] = [];

  for (const root of SCANNED_ROOTS) {
    for (const { full, relative } of collectSourceFiles(
      path.join(REPO_ROOT, root),
      root,
    )) {
      if (relative === OWNER) {
        continue;
      }
      const source = readFileSync(full, "utf-8");
      if (DUPLICATE_DECLARATION.test(source)) {
        duplicateOwners.push(relative);
      }
      for (const name of findRecursiveEdgeTrimmers(source)) {
        recursiveTrimmers.push(`${relative}#${name}`);
      }
    }
  }

  expect(duplicateOwners).toEqual([]);
  expect(recursiveTrimmers).toEqual([]);
});

test("guard pattern catches a recursive per-level inline trimmer under any name", () => {
  const bad = `
    const cleanRuns = (inlines: readonly Inline[]): Inline[] => {
      const out: Inline[] = [];
      for (const node of inlines) {
        if (node.type === "text") {
          out.push({ ...node, text: node.text.replace(/\\s+/gu, " ") });
        } else if (hasInlineChildren(node)) {
          out.push({ ...node, children: cleanRuns(node.children) });
        }
      }
      const first = out.at(0);
      if (first?.type === "text") first.text = first.text.trimStart();
      return out;
    };
  `;
  const good = `
    const collapseRuns = (inlines: readonly Inline[]): Inline[] => {
      const out: Inline[] = [];
      for (const node of inlines) {
        if (node.type === "text") {
          out.push({ ...node, text: node.text.replace(/\\s+/gu, " ") });
        } else if (hasInlineChildren(node)) {
          out.push({ ...node, children: collapseRuns(node.children) });
        }
      }
      return out;
    };
    const trimOuter = (inlines: readonly Inline[]): Inline[] => {
      return inlines.map((n) => (n.type === "text" ? { ...n, text: n.text.trimEnd() } : n));
    };
  `;
  expect(findRecursiveEdgeTrimmers(bad)).toEqual(["cleanRuns"]);
  expect(findRecursiveEdgeTrimmers(good)).toEqual([]);
});
