import { VAT_PAYER_REQUIRES_VAT_ID } from "@/api/handlers/seller-profiles/schema";
import updateSeller from "@/api/handlers/seller-profiles/update";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withIssuers } from "@/api/tests/helpers/issuer-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  updateSeller,
  "clearing an issuer VAT ID requires ending its payer status and leaves the default issuer intact",
  async (verify, databaseUrl) => {
    await withIssuers(
      databaseUrl,
      async ({ context, userId, read, target, current }) => {
        const changes = { legalName: "Kanzlei Elbe Partners", vatId: null };
        const input = (body: {
          legalName: string;
          vatId: null;
          vatPayer?: boolean;
        }) =>
          createTestHandlerContext<Parameters<typeof updateSeller.handler>[0]>({
            ...context("PATCH", "owner", {
              sellerProfileId: target.id,
            }),
            params: { sellerProfileId: target.id },
            body,
          });
        const { status, ...response } = VAT_PAYER_REQUIRES_VAT_ID;
        const corrected = { ...changes, vatPayer: false };
        await verify({
          read,
          before: { issuers: new Set([current, target]), events: [] },
          refused: input(changes),
          refusal: { code: status, response },
          retry: input(corrected),
          success: { id: target.id },
          after: {
            issuers: new Set([{ ...target, ...corrected }, current]),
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
