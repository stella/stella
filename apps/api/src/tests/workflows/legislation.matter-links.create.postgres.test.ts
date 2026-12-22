import { panic } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { legislationMatterLinks } from "@/api/db/schema";
import link from "@/api/handlers/legislation/matter-links/create";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withLegalMatterLinks } from "@/api/tests/helpers/legal-matter-links";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  link,
  "a corrected provision links the selected consolidation once without changing the other matter",
  async (verify, databaseUrl) => {
    await withLegalMatterLinks(
      databaseUrl,
      async ({
        context,
        read,
        before,
        provision,
        scopedDb,
        nextProvisionId: provisionId,
      }) => {
        const route = "/v1/legislation/matter-links/:workspaceId";
        const {
          statuteId,
          appliedVersion,
          jurisdiction,
          workspaceId,
          linkedBy,
        } = provision;
        const input = (anchor: string) =>
          createTestHandlerContext<Parameters<typeof link.handler>[0]>({
            ...context(route),
            body: v.parse(link.config.body, {
              statuteId,
              version: appliedVersion,
              jurisdiction,
              provisionId: anchor,
            }),
          });
        const expected = (id: string) => ({ ...provision, id, provisionId });
        await verify({
          read,
          before,
          refused: input("p999"),
          refusal: {
            code: 404,
            response: {
              code: "LEGISLATION_PROVISION_NOT_FOUND",
              message: "Statute provision version not found",
            },
          },
          retry: () => input(provisionId),
          replay: "stored-response",
          seededIds: Array.from(before.provisions, (row) => row.id),
          createdResponse: {
            idKey: "id",
            expected,
            readStoredTimestamps: async (id) =>
              await scopedDb(async (tx) => {
                const [row] = await tx
                  .select({
                    createdAt: legislationMatterLinks.createdAt,
                  })
                  .from(legislationMatterLinks)
                  .where(
                    and(
                      eq(legislationMatterLinks.workspaceId, workspaceId),
                      eq(
                        legislationMatterLinks.id,
                        v.parse(resourceIdSchema("legislationMatterLink"), id),
                      ),
                    ),
                  );
                return row ?? panic("Missing saved provision");
              }),
          },
          created: (id) => ({
            ...before,
            provisions: new Set([...before.provisions, expected(id)]),
            events: [
              {
                workspaceId,
                userId: linkedBy,
                action: AUDIT_ACTION.CREATE,
                resourceType: AUDIT_RESOURCE_TYPE.LEGISLATION_MATTER_LINK,
                resourceId: id,
              },
            ],
          }),
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
