// Guard reviewable SQL scan shapes. A nearby sql-perf-allow comment must give
// a concrete bound. Per-source counts require single-source equality; grouped
// source facets are not covered.

import { eslintCompatPlugin } from "@oxlint/plugins";
import path from "node:path";

import { repoRelativePath } from "@stll/portable-path";

import { analyzeParsedSqlPerf } from "../scripts/sql-perf-detector.ts";
import { parseLintSource } from "./lint-source.ts";
import { filenameForContext } from "./utils.ts";

const ROOT = path.resolve(import.meta.dirname, "..");

const message = (shape: string) =>
  `${shape} can scan rows before output is bounded. Use // sql-perf-allow: ` +
  `small table <name>, index <name>, or bounded by <description> when safe.`;

export default eslintCompatPlugin({
  meta: { name: "sql-perf" },
  rules: {
    "sql-perf": {
      meta: {
        type: "problem",
        messages: {
          "leading-wildcard": message("Leading-wildcard LIKE"),
          "s3-key-like": message("LIKE on an S3-key column"),
          "group-by-expression": message("Corpus GROUP BY expression"),
          "or-subquery": message("OR with a subquery operand"),
          "optional-keyset": message(
            "An optional keyset bound (<param> IS NULL OR <column> > <param>)",
          ),
          "per-source-full-count": message(
            "Per-source full COUNT or SUM(1) aggregation over a corpus table",
          ),
          "json-self-rewrite":
            "A jsonb column of a high-volume table rebuilt from itself is a " +
            "new value even when its content is unchanged, so the update " +
            "cannot be heap-only. Keep the stored value when nothing changes " +
            "(CASE WHEN … IS NOT DISTINCT FROM … THEN <column>, or IS " +
            "DISTINCT FROM in the WHERE), or use // sql-perf-allow: changes " +
            "<when> if every write is a real change.",
          comment: "{{reason}}",
        },
      },
      createOnce(context) {
        return {
          Program() {
            const filename = filenameForContext(context);
            const relative = repoRelativePath(ROOT, path.resolve(filename));
            const { hits, commentErrors } = analyzeParsedSqlPerf(
              parseLintSource(relative, context.sourceCode),
            );
            for (const error of commentErrors) {
              context.report({
                loc: { line: error.line, column: 1 },
                messageId: "comment",
                data: { reason: error.message },
              });
            }
            for (const hit of hits) {
              context.report({
                loc: { line: hit.line, column: hit.column },
                messageId: hit.kind,
              });
            }
          },
        };
      },
    },
  },
});
