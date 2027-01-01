import { panic } from "better-result";
import { isNull } from "drizzle-orm";

import { settlementAccounts } from "@/api/db/schema";
import archiveSettlementAccount from "@/api/handlers/seller-profiles/accounts/archive";
import { issuerSettings } from "@/api/tests/helpers/billing-settings-workflow";
import { billingActors, FORBIDDEN } from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  archiveSettlementAccount,
  "archiving a settlement account clears its default flag and leaves sibling accounts active",
  async (verify, fixture) => {
    const actors = await billingActors(fixture);
    const { current } = await issuerSettings(actors);
    const [target, neighbor] = await actors.testDb
      .insert(settlementAccounts)
      .values([
        {
          organizationId: actors.people.owner.organizationId,
          sellerProfileId: current.id,
          label: "Brno EUR account",
          currency: "EUR",
          scheme: "iban",
          iban: "DE89370400440532013000",
          isDefault: true,
        },
        {
          organizationId: actors.people.owner.organizationId,
          sellerProfileId: current.id,
          label: "London GBP account",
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
        isDefault: settlementAccounts.isDefault,
      });

    if (!target || !neighbor) {
      panic("Expected seeded settlement accounts");
    }

    const read = async () => {
      const active = await actors.testDb
        .select({
          id: settlementAccounts.id,
          label: settlementAccounts.label,
          isDefault: settlementAccounts.isDefault,
        })
        .from(settlementAccounts)
        .where(isNull(settlementAccounts.archivedAt));
      return {
        active: new Set(
          active.filter(
            (row) => row.id === target.id || row.id === neighbor.id,
          ),
        ),
      };
    };

    const input = (by: "intern" | "owner") =>
      actors.request(archiveSettlementAccount, {
        by,
        method: "POST",
        route: `/v1/seller-profiles/${current.id}/accounts/${target.id}/archive`,
        params: {
          sellerProfileId: current.id,
          settlementAccountId: target.id,
        },
      });

    await verify({
      read,
      before: { active: new Set([target, neighbor]) },
      refused: input("intern"),
      refusal: FORBIDDEN,
      retry: () => input("owner"),
      replay: {
        code: 404,
        response: {
          code: "settlement_account_not_found",
          message: "Settlement account not found",
        },
      },
      success: { id: target.id, archived: true },
      after: { active: new Set([neighbor]) },
    });
  },
);
