import setDefault from "@/api/handlers/seller-profiles/default/update";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withIssuers } from "@/api/tests/helpers/issuer-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  setDefault,
  "selecting an issuer transfers the default once without changing either VAT registration",
  async (verify, databaseUrl) => {
    await withIssuers(
      databaseUrl,
      async ({ context, userId, read, target, current }) => {
        const input = (role: "owner" | "intern") =>
          createTestHandlerContext<Parameters<typeof setDefault.handler>[0]>({
            ...context("POST", role, {
              sellerProfileId: target.id,
              child: "/default",
            }),
            params: { sellerProfileId: target.id },
          });
        await verify({
          read,
          before: { issuers: new Set([current, target]), events: [] },
          refused: input("intern"),
          refusal: {
            code: 403,
            response: { code: "forbidden", message: "Forbidden" },
          },
          retry: () => input("owner"),
          replay: "same-success",
          success: { id: target.id, isDefault: true },
          after: {
            issuers: new Set([
              { ...target, isDefault: true },
              { ...current, isDefault: false },
            ]),
            events: [
              { action: AUDIT_ACTION.UPDATE, resourceId: target.id, userId },
            ],
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
