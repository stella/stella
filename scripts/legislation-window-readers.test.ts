import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
// Stored dates select text and index bounds. Only the contract interprets a
// null end for display, and only the server judges standing.
const storedWindows = new Set([
  "packages/api-contract/src/legislation-expression.ts",
  "packages/api-contract/src/statute-version.ts",
  "apps/api/src/handlers/legislation/version-windows.ts",
  "apps/api/src/handlers/legislation/ingestion.ts",
  "apps/api/src/handlers/legislation/revision.ts",
  "apps/api/src/handlers/legislation/work-windows.ts",
  "apps/api/src/lib/legal-search/legislation-ingestion-types.ts",
  "apps/api/src/lib/legal-search/legislation-validity-window.ts",
  "apps/api/src/lib/legal-search/legislation-index-window.ts",
  "apps/api/src/lib/legal-search/corpus-index-projection-builder.ts",
]);

// Lexical census of direct field reads in reader sources. It cannot follow
// renamed aliases, computed keys or predicates hidden behind other functions.
const derivesOpenEnd = (source: string) =>
  /\b(?:versionValidTo|validTo)\s*(?:[!=]==?\s*null\b|\?\?)/u.test(source) ||
  /(?:\bnull\s*[!=]==?\s*|!(?!=)\s*)(?:[\w$]+\??\.)*(?:versionValidTo|validTo)\b/u.test(
    source,
  ) ||
  /\{\s*type:\s*["']open["']\s*\}/u.test(source);

const roots = new Bun.Glob("{apps,packages}/*/src");
test.each([...roots.scanSync({ cwd: root, onlyFiles: false })])(
  "%s legislation readers obtain open ends from legislationWindowEnd",
  (directory) => {
    const readers = new Bun.Glob(`${directory}/**/*.{ts,tsx}`);
    const offenders = [];
    for (const file of readers.scanSync({ cwd: root, onlyFiles: true })) {
      if (
        storedWindows.has(file) ||
        /(?:\.test[.-]|\.fixture\.|\/tests\/|\/routes\/dev\/|\/generated\/)/u.test(
          file,
        )
      ) {
        continue;
      }
      const source = readFileSync(path.join(root, file), "utf-8");
      const reader =
        /(?:legislation|statute|provision|wording|decision-reader|legal-reader)/iu.test(
          file,
        ) || /\b(?:versionValidTo|LegislationWindowEnd)\b/u.test(source);
      if (reader && derivesOpenEnd(source)) {
        offenders.push(file);
      }
    }
    expect(offenders.toSorted()).toEqual([]);
  },
);
