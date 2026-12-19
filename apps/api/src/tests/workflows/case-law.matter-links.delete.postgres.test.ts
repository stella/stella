import unlink from "@/api/handlers/case-law/matter-links/delete";
import { AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withLegalMatterLinks } from "@/api/tests/helpers/legal-matter-links";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  unlink,
  "unlinking a decision preserves the other matter’s note and the other citation",
  async (verify, databaseUrl) => {
    await withLegalMatterLinks(
      databaseUrl,
      async ({
        context,
        read,
        before,
        event,
        citation,
        siblingCitation,
        retainedCitations,
      }) => {
        const input = (linkId: SafeId<"caseLawMatterLink">) =>
          createTestHandlerContext<Parameters<typeof unlink.handler>[0]>(
            context("/v1/case/matter-links/:workspaceId/:linkId", linkId),
          );
        await verify({
          read,
          before,
          refused: input(siblingCitation.id),
          refusal: {
            code: 404,
            response: { message: "Matter link not found" },
          },
          retry: input(citation.id),
          success: { success: true },
          after: {
            ...before,
            citations: new Set(retainedCitations),
            events: [
              {
                ...event,
                resourceType: AUDIT_RESOURCE_TYPE.CASE_LAW_MATTER_LINK,
                resourceId: citation.id,
              },
            ],
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
