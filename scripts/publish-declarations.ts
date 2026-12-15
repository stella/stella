import { panic } from "better-result";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { parseSource } from "../packages/scripts/src/syntax-tree.ts";

/** Declaration imports bind types independently of their emitted order. */
export const canonicalizeDeclarationImports = (source: string): string => {
  const imports = parseSource("output.d.ts", source).program.body.filter(
    (statement) => statement.type === "ImportDeclaration",
  );
  const ordered = imports
    .map((statement) => source.slice(statement.start, statement.end))
    .toSorted();
  let result = "";
  let offset = 0;
  for (const [index, statement] of imports.entries()) {
    result += source.slice(offset, statement.start);
    result += ordered.at(index) ?? panic("declaration import count changed");
    offset = statement.end;
  }
  return result + source.slice(offset);
};

export const canonicalizePublishedDeclarations = (directory: string): void => {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const filename = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      canonicalizePublishedDeclarations(filename);
      continue;
    }
    if (!entry.isFile() || !/\.d\.(?:ts|mts|cts)$/u.test(entry.name)) {
      continue;
    }
    const source = readFileSync(filename, "utf-8");
    const canonical = canonicalizeDeclarationImports(source);
    if (canonical !== source) {
      writeFileSync(filename, canonical);
    }
  }
};
