import { eq } from "drizzle-orm";
import * as v from "valibot";

import { clauseVariants } from "@/api/db/schema";
import createVariant from "@/api/handlers/clauses/variants/create";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import { withClauseWorkflow } from "@/api/tests/helpers/clause-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  createVariant,
  "a new variant joins its clause last, once even when it is sent twice, and leaves the wording templates use",
  async (verify, databaseUrl) => {
    await withClauseWorkflow(
      databaseUrl,
      async ({ context, db, actorUserId, read, before, target, link }) => {
        const label = "Long";
        const body = [{ text: "Five years." }];
        const input = (clauseId: typeof target.id) =>
          createTestHandlerContext<Parameters<typeof createVariant.handler>[0]>(
            {
              ...context(
                "owner",
                new Request(
                  `https://example.test/v1/clauses/${clauseId}/variants`,
                  { method: "PUT" },
                ),
              ),
              params: { clauseId },
              body: v.parse(createVariant.config.body, { label, body }),
            },
          );
        await verify({
          read: async () => {
            const library = await read();
            return {
              ...library,
              variants: library.variants.toSorted(
                (a, b) =>
                  Number(b.id === link.clauseVariantId) -
                  Number(a.id === link.clauseVariantId),
              ),
            };
          },
          before,
          refused: input(createSafeId<"clause">()),
          refusal: { code: 404, response: { message: "Clause not found" } },
          retry: () => input(target.id),
          replay: "stored-response",
          created: (id) => ({
            ...before,
            variants: [
              ...before.variants,
              { id, clauseId: target.id, label, body },
            ],
            events: [
              {
                userId: actorUserId,
                action: AUDIT_ACTION.CREATE,
                resourceType: AUDIT_RESOURCE_TYPE.CLAUSE_VARIANT,
                resourceId: id,
              },
            ],
          }),
          createdResponse: {
            idKey: "id",
            expected: (id) => ({ id, label, sortOrder: 1 }),
            readStoredTimestamps: async (id) => {
              const [stored] = await db
                .select({ createdAt: clauseVariants.createdAt })
                .from(clauseVariants)
                .where(eq(clauseVariants.id, toSafeId<"clauseVariant">(id)));
              return stored ?? { createdAt: new Date(Number.NaN) };
            },
          },
          seededIds: [link.clauseVariantId],
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
