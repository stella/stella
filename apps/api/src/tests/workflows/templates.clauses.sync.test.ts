import handler from "@/api/handlers/templates/clauses/sync";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { LIBRARY_FORBIDDEN } from "@/api/tests/helpers/library-rls-actor";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";
import { seedTemplateLinks } from "@/api/tests/helpers/template-link-workflow";

testRlsWriteWorkflow(
  handler,
  "syncing one link moves it to the published version and leaves its neighbor pinned",
  async (verify, fixture) => {
    const { context, templateId, first, second, read, before, userId } =
      await seedTemplateLinks(fixture);
    const input = (role: "intern" | "owner") =>
      createTestHandlerContext<Parameters<typeof handler.handler>[0]>({
        ...context({
          role,
          method: "POST",
          route: "/v1/templates/:templateId/clauses/:linkId/sync",
        }),
        params: { templateId, linkId: first.link.id },
      });
    await verify({
      read,
      before,
      refused: input("intern"),
      refusal: LIBRARY_FORBIDDEN,
      retry: input("owner"),
      success: { id: first.link.id, clauseVersionId: first.latest },
      after: {
        links: [{ ...first.link, clauseVersionId: first.latest }, second.link],
        events: new Set([
          { userId, action: AUDIT_ACTION.UPDATE, resourceId: first.link.id },
        ]),
      },
    });
  },
);
