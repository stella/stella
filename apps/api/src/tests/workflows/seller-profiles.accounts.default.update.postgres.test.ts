import { panic } from "better-result";
import { eq } from "drizzle-orm";

import { settlementAccounts } from "@/api/db/schema";
import setDefaultSettlementAccount from "@/api/handlers/seller-profiles/accounts/default/update";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withIssuers } from "@/api/tests/helpers/issuer-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  setDefaultSettlementAccount,
  "switching the default settlement account for one currency transfers default within that currency and preserves other currencies",
  async (verify, databaseUrl) => {
    await withIssuers(
      databaseUrl,
      async ({ context, scopedRead, current, organizationId }) => {
        const [firstEur, secondEur, gbp] = await scopedRead(async (tx) =>
          tx
            .insert(settlementAccounts)
            .values([
              {
                organizationId,
                sellerProfileId: current.id,
                label: "Primary EUR",
                currency: "EUR",
                scheme: "iban",
                iban: "DE89370400440532013000",
                isDefault: true,
              },
              {
                organizationId,
                sellerProfileId: current.id,
                label: "Secondary EUR",
                currency: "EUR",
                scheme: "iban",
                iban: "SK3112000000198742637541",
                isDefault: false,
              },
              {
                organizationId,
                sellerProfileId: current.id,
                label: "Primary GBP",
                currency: "GBP",
                scheme: "uk_domestic",
                sortCode: "203253",
                accountNumber: "12345678",
                isDefault: true,
              },
            ])
            .returning({
              id: settlementAccounts.id,
              currency: settlementAccounts.currency,
              isDefault: settlementAccounts.isDefault,
            }),
        );

        if (!firstEur || !secondEur || !gbp) {
          panic("Expected seeded settlement accounts");
        }

        const read = async () => {
          const rows = await scopedRead(async (tx) =>
            tx
              .select({
                id: settlementAccounts.id,
                currency: settlementAccounts.currency,
                isDefault: settlementAccounts.isDefault,
              })
              .from(settlementAccounts)
              .where(eq(settlementAccounts.sellerProfileId, current.id)),
          );
          return {
            accounts: new Set(
              rows.filter(
                (r) =>
                  r.id === firstEur.id ||
                  r.id === secondEur.id ||
                  r.id === gbp.id,
              ),
            ),
          };
        };

        const input = (role: "owner" | "intern") =>
          createTestHandlerContext<
            Parameters<typeof setDefaultSettlementAccount.handler>[0]
          >({
            ...context("POST", role, {
              sellerProfileId: current.id,
              settlementAccountId: secondEur.id,
              child: "/default",
            }),
            params: {
              sellerProfileId: current.id,
              settlementAccountId: secondEur.id,
            },
          });

        await verify({
          read,
          before: { accounts: new Set([firstEur, secondEur, gbp]) },
          refused: input("intern"),
          refusal: {
            code: 403,
            response: { code: "forbidden", message: "Forbidden" },
          },
          retry: () => input("owner"),
          replay: "same-success",
          success: { id: secondEur.id, isDefault: true },
          after: {
            accounts: new Set([
              { ...firstEur, isDefault: false },
              { ...secondEur, isDefault: true },
              gbp,
            ]),
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
