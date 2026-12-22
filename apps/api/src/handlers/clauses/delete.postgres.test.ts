import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import type { SafeDb } from "@/api/db/safe-db-types";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { withClauseWorkflow } from "@/api/tests/helpers/clause-workflow";

import { deleteClauseHandler } from "./delete";
import { deleteVariantHandler } from "./variants";

describe.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "concurrent clause library deletions",
  () => {
    test.each(["clause", "variant"] as const)(
      "removes a %s once and records only the winning deletion",
      async (kind) => {
        await withClauseWorkflow(
          process.env["DATABASE_URL"] ?? "",
          async ({ context, actorUserId, target, sibling, link, read }) => {
            const committed = Promise.withResolvers<undefined>();
            let arrivals = 0;
            const remove = async () => {
              const owner = context("owner");
              let first = true;
              const safeDb: SafeDb = async (run, retry) => {
                const result = await owner.safeDb(run, retry);
                // Wait outside the transaction so neither request holds a row
                // lock. A separate preflight read would now have succeeded for
                // both callers before either could issue its DELETE.
                if (first) {
                  first = false;
                  arrivals++;
                  if (arrivals === 2) {
                    committed.resolve(undefined);
                  }
                  await committed.promise;
                }
                return result;
              };
              const options = {
                safeDb,
                organizationId: owner.session.activeOrganizationId,
                clauseId: target.id,
                recordAuditEvent: owner.audit,
              };
              return kind === "clause"
                ? await Result.gen(() => deleteClauseHandler(options))
                : await Result.gen(() =>
                    deleteVariantHandler({
                      ...options,
                      variantId: link.clauseVariantId,
                    }),
                  );
            };
            const results = await Promise.all([remove(), remove()]);
            expect(arrivals).toBe(2);
            expect(results.filter((result) => result.isOk())).toHaveLength(1);
            expect(results.find((result) => result.isErr())).toMatchObject({
              error: {
                status: 404,
                code:
                  kind === "clause"
                    ? "clause_not_found"
                    : "clause_variant_not_found",
                message:
                  kind === "clause" ? "Clause not found" : "Variant not found",
              },
            });
            const saved = await read();
            expect(saved.clauses).toEqual(
              kind === "clause"
                ? { [sibling.id]: sibling }
                : { [sibling.id]: sibling, [target.id]: target },
            );
            expect(saved.variants).toEqual([]);
            expect(saved.events).toEqual([
              {
                action: AUDIT_ACTION.DELETE,
                resourceType:
                  kind === "clause"
                    ? AUDIT_RESOURCE_TYPE.CLAUSE
                    : AUDIT_RESOURCE_TYPE.CLAUSE_VARIANT,
                resourceId:
                  kind === "clause" ? target.id : link.clauseVariantId,
                userId: actorUserId,
              },
            ]);
          },
        );
      },
    );
  },
);
