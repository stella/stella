import { panic } from "better-result";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import { templateClauses } from "@/api/db/schema";
import link from "@/api/handlers/templates/clauses/link";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withPostgresActor } from "@/api/tests/helpers/postgres-actor-workflow";
import { seedTemplateLinks } from "@/api/tests/helpers/template-link-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  link,
  "a clause linked without a slot joins the template once, even when it is sent twice, comes last and pins the version published now",
  async (verify, databaseUrl) => {
    await withPostgresActor(databaseUrl, async (fixture) => {
      const library = await seedTemplateLinks(fixture);
      const { context, templateId, first, second, read, before, userId } =
        library;
      const { testDb } = fixture;
      const input = (clauseId: typeof first.link.clauseId) =>
        createTestHandlerContext<Parameters<typeof link.handler>[0]>({
          ...context({
            role: "owner",
            method: "PUT",
            route: "/v1/templates/:templateId/clauses",
          }),
          params: { templateId },
          body: v.parse(link.config.body, { clauseId }),
        });
      const added = {
        clauseId: first.link.clauseId,
        clauseVersionId: first.latest,
        slotName: null,
        sortOrder: 2,
      };
      await verify({
        read,
        before,
        refused: input(createSafeId<"clause">()),
        refusal: { code: 404, response: { message: "Clause not found" } },
        retry: () => input(first.link.clauseId),
        replay: "stored-response",
        created: (id) => ({
          links: [first.link, second.link, { id, ...added }],
          events: new Set([
            { userId, action: AUDIT_ACTION.CREATE, resourceId: id },
          ]),
        }),
        createdResponse: {
          idKey: "id",
          expected: (id) => ({ id, ...added, clauseVariantId: null }),
          createdAtKey: "insertedAt",
          readStoredTimestamps: async (id) => {
            const [row] = await testDb
              .select({ createdAt: templateClauses.insertedAt })
              .from(templateClauses)
              .where(eq(templateClauses.id, toSafeId<"templateClause">(id)));
            return row ?? panic("Missing created link");
          },
        },
        seededIds: [first.link.id, second.link.id],
      });
    });
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
