import { deepStrictEqual } from "node:assert";

import handler from "@/api/handlers/templates/clauses/unlink";
import { unwrapStatus } from "@/api/http/status";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { LIBRARY_FORBIDDEN } from "@/api/tests/helpers/library-rls-actor";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";
import { seedTemplateLinks } from "@/api/tests/helpers/template-link-workflow";

testRlsWriteWorkflow(
  handler,
  "unlinking one clause keeps the neighboring link and its place",
  async (verify, fixture) => {
    const { context, templateId, first, second, read, before, userId } =
      await seedTemplateLinks(fixture);
    const input = (role: "intern" | "owner") =>
      createTestHandlerContext<Parameters<typeof handler.handler>[0]>({
        ...context({
          role,
          method: "DELETE",
          route: "/v1/templates/:templateId/clauses/:linkId",
        }),
        params: { templateId, linkId: first.link.id },
      });
    await verify({
      read,
      before,
      refused: input("intern"),
      refusal: LIBRARY_FORBIDDEN,
      retry: input("owner"),
      success: {},
      after: {
        links: [second.link],
        events: new Set([
          { userId, action: AUDIT_ACTION.DELETE, resourceId: first.link.id },
        ]),
      },
    });
    // The missing link is named, so it is not taken for a missing template.
    deepStrictEqual(unwrapStatus(await handler.handler(input("owner"))), {
      code: 404,
      value: {
        code: "template_clause_link_not_found",
        message: "Link not found",
      },
    });
  },
);
