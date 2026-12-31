import { expect } from "bun:test";
import { eq } from "drizzle-orm";
import { deepStrictEqual } from "node:assert";

import { auditLogs, sellerProfiles } from "@/api/db/schema";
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
      async ({ context, userId, scopedRead, read, target, current }) => {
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

        // The history names the bank fields that changed, never their values.
        const bank = {
          iban: "GB82WEST12345698765432",
          accountNumber: "98765432",
        };
        deepStrictEqual(
          await updateSeller.handler(
            createTestHandlerContext<
              Parameters<typeof updateSeller.handler>[0]
            >({
              ...context("PATCH", "owner", { sellerProfileId: target.id }),
              params: { sellerProfileId: target.id },
              body: { ...bank, iban: "GB82 WEST 1234 5698 7654 32" },
            }),
          ),
          { id: target.id },
        );
        const { profile, history } = await scopedRead(async (tx) => ({
          profile: await tx
            .select({
              iban: sellerProfiles.iban,
              accountNumber: sellerProfiles.accountNumber,
            })
            .from(sellerProfiles)
            .where(eq(sellerProfiles.id, target.id)),
          history: await tx
            .select()
            .from(auditLogs)
            .where(eq(auditLogs.resourceId, target.id)),
        }));
        deepStrictEqual(profile, [bank]);
        expect(history).toHaveLength(2);
        expect(history).toContainEqual(
          expect.objectContaining({
            metadata: expect.objectContaining({
              changedFields: ["iban", "accountNumber"],
            }),
          }),
        );
        // Without spaces, so the IBAN is found as it was typed, too.
        const recorded = JSON.stringify(history).replaceAll(/\s/gu, "");
        expect(recorded).not.toContain(bank.iban);
        expect(recorded).not.toContain(bank.accountNumber);
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
