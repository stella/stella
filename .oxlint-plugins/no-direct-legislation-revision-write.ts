// A legislation body and its version metadata describe one fetched revision.
// Partial owners may only write their explicit, unrelated column sets. Raw SQL
// and mutable aliases are outside this syntax guard's detection boundary.
import { eslintCompatPlugin } from "@oxlint/plugins";

import { replayWriteSetColumns } from "../scripts/status-write-shapes.ts";
import {
  filenameForContext,
  getPropertyName,
  isAstNode,
  isTestFile,
  memberPropertyName,
  resolveImport,
  unwrapExpression,
} from "./utils.ts";

const RULE_NAME = "no-direct-legislation-revision-write";
const OWNER_PATH = "apps/api/src/handlers/legislation/ingestion.ts";
const FIXTURE_FILE_SUFFIX =
  ".oxlint-plugins/__fixtures__/no-direct-legislation-revision-write.fixture.ts";
export const LEGISLATION_PARTIAL_WRITERS = {
  "apps/api/src/handlers/legislation/withdrawal.ts": [
    "sourceObservationOrder",
    "windowDisposition",
    "windowDispositionBasis",
  ],
  "apps/api/src/lib/scheduler/tasks/legislation-expression-id-backfill.ts": [
    "publisherExpressionId",
    "updatedAt",
  ],
  // Projection bookkeeping keeps the document's public freshness, so these
  // owners write `updated_at` only back to itself.
  "apps/api/src/lib/legal-search/corpus-index-projection-bootstrap.ts": [
    "projectionEpoch",
    "updatedAt",
  ],
  "apps/api/src/lib/legal-search/corpus-index-projection-desired-state.ts": [
    "projectionEpoch",
    "updatedAt",
  ],
  // The corpus storage backfill records where an existing inline body was
  // stored and its hash, and projects the document in the same transaction.
  "apps/api/src/lib/legal-search/corpus-projectability-write.ts": [
    "textS3Key",
    "normalizedS3Key",
    "astS3Key",
    "contentHash",
  ],
  // Derived from the stored body, never part of it: the summary records the
  // payload revision it was computed from instead of advancing one.
  "apps/api/src/lib/legal-search/legislation-version-changes.ts": [
    "changeSummary",
    "updatedAt",
  ],
} as const;
const MUTATION_METHODS = new Set(["insert", "update", "delete"]);

const hasOnlyAllowedColumns = (
  { parent: member }: { parent?: unknown },
  allowed: readonly string[],
  plans: ReturnType<typeof replayWriteSetColumns>,
): boolean => {
  if (
    !isAstNode(member) ||
    member.type !== "MemberExpression" ||
    memberPropertyName(member) !== "set"
  ) {
    return false;
  }
  const call = member.parent;
  if (!isAstNode(call) || call.type !== "CallExpression") {
    return false;
  }
  const payload = Array.isArray(call.arguments)
    ? unwrapExpression(call.arguments.at(0))
    : null;
  if (payload?.type === "MemberExpression") {
    const plan = plans.get(payload.range[0]);
    return (
      plan?.table === "legislationDocuments" &&
      plan.writtenColumns.every((column) => allowed.includes(column))
    );
  }
  return (
    payload?.type === "ObjectExpression" &&
    Array.isArray(payload.properties) &&
    payload.properties.every(
      (property: unknown) =>
        isAstNode(property) &&
        property.type === "Property" &&
        property.computed !== true &&
        property.kind === "init" &&
        allowed.includes(getPropertyName(property.key) ?? ""),
    )
  );
};

export default eslintCompatPlugin({
  meta: { name: RULE_NAME },
  rules: {
    [RULE_NAME]: {
      meta: {
        type: "problem",
        messages: {
          directWrite:
            "Write legislation body and version metadata through handlers/legislation/ingestion.ts. Partial owners may update only their declared unrelated columns with an explicit object literal.",
        },
        schema: [],
      },
      createOnce(context) {
        let allowedColumns: readonly string[] = [];
        let plans: ReturnType<typeof replayWriteSetColumns> = new Map();
        return {
          before() {
            const filename = filenameForContext(context);
            allowedColumns =
              Object.entries(LEGISLATION_PARTIAL_WRITERS).find(([owner]) =>
                filename.endsWith(owner),
              )?.[1] ?? [];
            // Implicit schema hooks already accompany literal SETs; only
            // explicitly written (including modifiedAt) columns consume the
            // partial owner's existing allowance.
            plans =
              allowedColumns.length === 0
                ? new Map()
                : replayWriteSetColumns({
                    content: context.sourceCode.text,
                    file: filename,
                  });
            return (
              filename.endsWith(FIXTURE_FILE_SUFFIX) ||
              (filename.includes("apps/api/src/") &&
                !filename.endsWith(OWNER_PATH) &&
                !isTestFile(filename))
            );
          },
          CallExpression(node) {
            const callee = unwrapExpression(node.callee);
            if (callee?.type !== "MemberExpression") {
              return;
            }
            const method = memberPropertyName(callee);
            if (method === null || !MUTATION_METHODS.has(method)) {
              return;
            }
            const table = resolveImport(context, node.arguments.at(0));
            if (
              table?.imported !== "legislationDocuments" ||
              ![
                "apps/api/src/db/schema",
                "apps/api/src/db/schema/legislation",
              ].includes(table.moduleId)
            ) {
              return;
            }
            if (
              method === "update" &&
              allowedColumns.length > 0 &&
              hasOnlyAllowedColumns(node, allowedColumns, plans)
            ) {
              return;
            }
            context.report({ node, messageId: "directWrite" });
          },
        };
      },
    },
  },
});
