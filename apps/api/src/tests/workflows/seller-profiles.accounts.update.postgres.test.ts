import { panic } from "better-result";
import { eq } from "drizzle-orm";

import { settlementAccounts } from "@/api/db/schema";
import updateSettlementAccount from "@/api/handlers/seller-profiles/accounts/update";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withIssuers } from "@/api/tests/helpers/issuer-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  updateSettlementAccount,
  "updating a settlement account normalizes its coordinates and leaves sibling accounts untouched",
  async (verify, databaseUrl) => {
    await withIssuers(
      databaseUrl,
      async ({ context, scopedRead, current, organizationId }) => {
        const [target, neighbor] = await scopedRead(async (tx) =>
          tx
            .insert(settlementAccounts)
            .values([
              {
                organizationId,
                sellerProfileId: current.id,
                label: "Vienna EUR operating",
                currency: "EUR",
                scheme: "iban",
                iban: "DE89370400440532013000",
                isDefault: true,
              },
              {
                organizationId,
                sellerProfileId: current.id,
                label: "London GBP operating",
                currency: "GBP",
                scheme: "uk_domestic",
                sortCode: "203253",
                accountNumber: "12345678",
                isDefault: true,
              },
            ])
            .returning({
              id: settlementAccounts.id,
              label: settlementAccounts.label,
              iban: settlementAccounts.iban,
              bic: settlementAccounts.bic,
            }),
        );

        if (!target || !neighbor) {
          panic("Expected seeded settlement accounts");
        }

        const read = async () => {
          const rows = await scopedRead(async (tx) =>
            tx
              .select({
                id: settlementAccounts.id,
                label: settlementAccounts.label,
                iban: settlementAccounts.iban,
                bic: settlementAccounts.bic,
              })
              .from(settlementAccounts)
              .where(eq(settlementAccounts.sellerProfileId, current.id)),
          );
          return {
            accounts: new Set(
              rows.filter((r) => r.id === target.id || r.id === neighbor.id),
            ),
          };
        };

        const input = (
          role: "owner" | "intern",
          body: Parameters<typeof updateSettlementAccount.handler>[0]["body"],
        ) =>
          createTestHandlerContext<
            Parameters<typeof updateSettlementAccount.handler>[0]
          >({
            ...context("PATCH", role, {
              sellerProfileId: current.id,
              settlementAccountId: target.id,
            }),
            params: {
              sellerProfileId: current.id,
              settlementAccountId: target.id,
            },
            body,
          });

        await verify({
          read,
          before: { accounts: new Set([target, neighbor]) },
          refused: input("intern", { label: "Renamed" }),
          refusal: {
            code: 403,
            response: { code: "forbidden", message: "Forbidden" },
          },
          retry: () =>
            input("owner", {
              label: "Vienna EUR primary",
              bic: "cobadeffxxx",
            }),
          replay: "same-success",
          success: { id: target.id },
          after: {
            accounts: new Set([
              {
                ...target,
                label: "Vienna EUR primary",
                bic: "COBADEFFXXX",
              },
              neighbor,
            ]),
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
