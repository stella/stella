import handler from "@/api/handlers/templates/outdated-clauses/sync";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { LIBRARY_FORBIDDEN } from "@/api/tests/helpers/library-rls-actor";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";
import { seedTemplateLinks } from "@/api/tests/helpers/template-link-workflow";

testRlsWriteWorkflow(
  handler,
  "syncing every outdated link moves each to its own published version",
  async (verify, fixture) => {
    const { context, templateId, first, second, read, before, userId } =
      await seedTemplateLinks(fixture);
    const input = (role: "intern" | "owner") =>
      createTestHandlerContext<Parameters<typeof handler.handler>[0]>({
        ...context({
          role,
          method: "POST",
          route: "/v1/templates/:templateId/clauses/sync",
        }),
        params: { templateId },
      });
    await verify({
      read,
      before,
      refused: input("intern"),
      refusal: LIBRARY_FORBIDDEN,
      retry: input("owner"),
      success: { syncedCount: 2 },
      after: {
        links: [first, second].map(({ link, latest }) => ({
          ...link,
          clauseVersionId: latest,
        })),
        events: new Set(
          [first, second].map(({ link }) => ({
            userId,
            action: AUDIT_ACTION.UPDATE,
            resourceId: link.id,
          })),
        ),
      },
    });
  },
);
