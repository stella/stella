import unlink from "@/api/handlers/legislation/matter-links/delete";
import { AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withLegalMatterLinks } from "@/api/tests/helpers/legal-matter-links";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  unlink,
  "unlinking a provision preserves the other matter’s link and neighboring provisions",
  async (verify, databaseUrl) => {
    await withLegalMatterLinks(
      databaseUrl,
      async ({
        context,
        read,
        before,
        event,
        provision,
        siblingProvision,
        retainedProvisions,
      }) => {
        const input = (linkId: SafeId<"legislationMatterLink">) =>
          createTestHandlerContext<Parameters<typeof unlink.handler>[0]>(
            context(
              "/v1/legislation/matter-links/:workspaceId/:linkId",
              linkId,
            ),
          );
        await verify({
          read,
          before,
          refused: input(siblingProvision.id),
          refusal: {
            code: 404,
            response: {
              code: "LEGISLATION_MATTER_LINK_NOT_FOUND",
              message: "Matter link not found",
            },
          },
          retry: input(provision.id),
          success: { success: true },
          after: {
            ...before,
            provisions: new Set(retainedProvisions),
            events: [
              {
                ...event,
                resourceType: AUDIT_RESOURCE_TYPE.LEGISLATION_MATTER_LINK,
                resourceId: provision.id,
              },
            ],
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
