import { panic } from "better-result";
/** bun scripts/letter-spacing-joins.ts DIRECTORY > joins.jsonl */
import { readdir } from "node:fs/promises";
import path from "node:path";

import {
  hasBlockInlines,
  parseDocumentAst,
} from "../packages/legal-ast/src/document-ast";
import { flattenInlineText } from "../packages/legal-ast/src/inline";
import { letterSpacingJoins } from "../packages/text-normalize/src/letter-spacing";

const directory =
  process.argv[2] ?? panic("Expected a directory of stored decisions");
const decoder = new TextDecoder("utf-8", { fatal: true });

function report(file: string, block: string, text: string) {
  const joins = new Set(letterSpacingJoins(text));
  if (joins.size === 0) {
    return;
  }
  let start = 0;
  let joined = false;
  for (let i = 0; i <= text.length; i++) {
    if (joins.has(i)) {
      joined = true;
    } else if (i === text.length || /\s/u.test(text.charAt(i))) {
      if (joined) {
        const printed = text.slice(start, i);
        console.log(
          JSON.stringify({
            file,
            block,
            start,
            printed,
            joined: printed.replaceAll(/\s/gu, ""),
          }),
        );
      }
      start = i + 1;
      joined = false;
    }
  }
}

const files = (await readdir(directory)).toSorted();
const trees = files.filter((file) => file.endsWith(".a.zst"));
const inputs =
  trees.length > 0
    ? trees
    : files.filter((file) => file.endsWith(".txt") || file.endsWith(".t.zst"));
if (inputs.length === 0) {
  panic("Expected .a.zst trees, .t.zst texts or .txt files");
}
for (const file of inputs) {
  const bytes = await Bun.file(path.join(directory, file)).bytes();
  const text = decoder.decode(
    file.endsWith(".zst") ? Bun.zstdDecompressSync(bytes) : bytes,
  );
  if (!file.endsWith(".a.zst")) {
    report(file, "text", text);
    continue;
  }
  // An empty stored tree has no inline text. Its separately served text
  // is a different projection, so identify that file on every result.
  if (text.trim() === "{}") {
    const companion = file.replace(/\.a\.zst$/u, ".t.zst");
    const plain = await Bun.file(path.join(directory, companion)).bytes();
    console.error(`Empty tree in ${file}, reading ${companion}`);
    report(companion, "text", decoder.decode(Bun.zstdDecompressSync(plain)));
    continue;
  }
  const ast =
    parseDocumentAst(text) ?? panic(`Invalid decision tree in ${file}`);
  for (const edition of [ast, ...(ast.furtherEditions ?? [])]) {
    for (const block of edition.blocks) {
      if (hasBlockInlines(block)) {
        report(file, block.id, flattenInlineText(block.inlines, "rendered"));
      } else if (block.type === "table") {
        for (const [index, cell] of block.rows.flat().entries()) {
          report(
            file,
            `${block.id}/${index}`,
            flattenInlineText(cell.inlines, "rendered"),
          );
        }
      }
    }
  }
}
