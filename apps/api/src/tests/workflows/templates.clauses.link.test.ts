import { panic } from "better-result";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import { templateClauses } from "@/api/db/schema";
import link from "@/api/handlers/templates/clauses/link";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";
import { seedTemplateLinks } from "@/api/tests/helpers/template-link-workflow";

testRlsWriteWorkflow(
  link,
  "a linked clause joins the template last and pins the version published now",
  async (verify, fixture) => {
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
        body: v.parse(link.config.body, { clauseId, slotName: "renewal" }),
      });
    const added = {
      clauseId: first.link.clauseId,
      clauseVersionId: first.latest,
      slotName: "renewal",
      sortOrder: 2,
    };
    await verify({
      read,
      before,
      refused: input(createSafeId<"clause">()),
      refusal: { code: 404, response: { message: "Clause not found" } },
      retry: input(first.link.clauseId),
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
  },
);
