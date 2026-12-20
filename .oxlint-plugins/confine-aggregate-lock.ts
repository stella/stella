import { eslintCompatPlugin } from "@oxlint/plugins";

import baseline from "../scripts/aggregate-lock-baseline.json" with { type: "json" };
import {
  AGGREGATE_LOCK_OWNER_FILES,
  aggregateLockBaseline,
  aggregateLockBaselineProblems,
  aggregateLockSites,
  aggregateLockSourceIncluded,
  ownerOnlyRowLockProblems,
  unorderedOwnerRowLockProblems,
} from "./aggregate-lock-sites.ts";
import { parseLintSource } from "./lint-source.ts";
import { repoRelativeFilename } from "./utils.ts";

const RULE_NAME = "confine-aggregate-lock";
export default eslintCompatPlugin({
  meta: { name: RULE_NAME },
  rules: {
    [RULE_NAME]: {
      meta: {
        type: "problem",
        messages: {
          unowned:
            "{{problem}}. Acquire aggregate locks through apps/api/src/lib/db/aggregate-lock.ts; remove migrated baseline rows.",
          ownerOnly: "{{problem}}.",
          unordered: "{{problem}}.",
        },
      },
      createOnce(context) {
        const resolvedFile = () => {
          const sourceFile = repoRelativeFilename(context);
          return sourceFile ===
            ".oxlint-plugins/__fixtures__/confine-aggregate-lock.fixture.ts"
            ? "apps/api/src/handlers/planted.ts"
            : sourceFile;
        };
        return {
          before() {
            const file = resolvedFile();
            return (
              aggregateLockSourceIncluded(file) ||
              AGGREGATE_LOCK_OWNER_FILES.has(file)
            );
          },
          Program(node) {
            const file = resolvedFile();
            const sites = aggregateLockSites(
              file,
              file.endsWith(".sql")
                ? context.sourceCode.text
                : parseLintSource(file, context.sourceCode),
            );
            if (AGGREGATE_LOCK_OWNER_FILES.has(file)) {
              for (const site of sites) {
                for (const problem of unorderedOwnerRowLockProblems([site])) {
                  context.report({
                    loc: { line: site.line, column: 1 },
                    messageId: "unordered",
                    data: { problem },
                  });
                }
              }
              return;
            }
            for (const site of sites) {
              for (const problem of ownerOnlyRowLockProblems([site])) {
                context.report({
                  loc: { line: site.line, column: 1 },
                  messageId: "ownerOnly",
                  data: { problem },
                });
              }
            }
            const actual = aggregateLockBaseline(sites);
            for (const problem of aggregateLockBaselineProblems({
              actual,
              baseline: baseline.filter((row) => row.file === file),
            })) {
              // Key-bearing problems point at their own acquisition; file-level
              // problems fall back to the first site.
              const site =
                sites.find((candidate) =>
                  problem.endsWith(
                    `: ${candidate.file}:${candidate.fingerprint}`,
                  ),
                ) ?? sites.at(0);
              context.report({
                ...(site === undefined
                  ? { node }
                  : { loc: { line: site.line, column: 1 } }),
                messageId: "unowned",
                data: { problem },
              });
            }
          },
        };
      },
    },
  },
});
