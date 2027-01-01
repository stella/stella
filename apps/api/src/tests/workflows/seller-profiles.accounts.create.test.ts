import { eq } from "drizzle-orm";
import * as v from "valibot";

import { settlementAccounts } from "@/api/db/schema";
import createSettlementAccount from "@/api/handlers/seller-profiles/accounts/create";
import { issuerSettings } from "@/api/tests/helpers/billing-settings-workflow";
import {
  billingActors,
  expectRefusals,
  FORBIDDEN,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  createSettlementAccount,
  "a settlement account is created once for an issuer profile and rejects invalid coordinates or unauthorized roles",
  async (verify, fixture) => {
    const actors = await billingActors(fixture);
    const { current } = await issuerSettings(actors);
    const read = async () => {
      const accounts = await actors.testDb
        .select({
          id: settlementAccounts.id,
          label: settlementAccounts.label,
          currency: settlementAccounts.currency,
          scheme: settlementAccounts.scheme,
          iban: settlementAccounts.iban,
          isDefault: settlementAccounts.isDefault,
        })
        .from(settlementAccounts)
        .where(eq(settlementAccounts.sellerProfileId, current.id));
      return { accounts: new Set(accounts) };
    };
    const before = await read();

    const input = (by: "intern" | "owner", body: object) =>
      actors.request(createSettlementAccount, {
        by,
        method: "POST",
        route: `/v1/seller-profiles/${current.id}/accounts`,
        params: { sellerProfileId: current.id },
        body: v.parse(createSettlementAccount.config.body, body),
      });

    const validBody = {
      scheme: "iban" as const,
      label: "Prague EUR operating",
      currency: "EUR",
      iban: "DE89 3704 0044 0532 0130 00",
    };

    await expectRefusals(createSettlementAccount, read, [
      { input: input("intern", validBody), refusal: FORBIDDEN },
    ]);

    await verify({
      read,
      before,
      refused: input("owner", {
        ...validBody,
        iban: "DE00 3704 0044 0532 0130 00",
      }),
      refusal: {
        code: 400,
        response: {
          code: "invalid_settlement_account",
          message: "IBAN checksum is invalid",
        },
      },
      retry: () => input("owner", validBody),
      replay: "stored-response",
      seededIds: Array.from(before.accounts, (a) => a.id),
      createdResponse: {
        idKey: "id",
        expected: (id) => ({ id, isDefault: true }),
      },
      created: (id) => ({
        accounts: new Set([
          ...before.accounts,
          {
            id,
            label: "Prague EUR operating",
            currency: "EUR",
            scheme: "iban",
            iban: "DE89370400440532013000",
            isDefault: true,
          },
        ]),
      }),
    });
  },
);
