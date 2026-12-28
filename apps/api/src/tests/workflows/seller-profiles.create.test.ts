import * as v from "valibot";

import createIssuer from "@/api/handlers/seller-profiles/create";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { issuerSettings } from "@/api/tests/helpers/billing-settings-workflow";
import {
  billingActors,
  expectRefusals,
  FORBIDDEN,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  createIssuer,
  "a further issuer is added once with its account and leaves the default issuer in place, and a VAT payer without a VAT ID is refused",
  async (verify, fixture) => {
    const actors = await billingActors(fixture);
    const { current, branch, read } = await issuerSettings(actors);
    const legalName = "Kancelář Labe";
    const vatId = "CZ12345678";
    const input = (by: "intern" | "owner", particulars: object) =>
      actors.request(createIssuer, {
        by,
        method: "POST",
        route: "/v1/seller-profiles",
        body: v.parse(createIssuer.config.body, {
          legalName,
          vatPayer: true,
          iban: "CZ65 0800 0000 1920 0014 5399",
          defaultCurrency: "CZK",
          ...particulars,
        }),
      });
    await expectRefusals(createIssuer, read, [
      { input: input("intern", { vatId }), refusal: FORBIDDEN },
      {
        input: input("owner", { vatId, iban: "CZ00 0800 0000 1920 0014 5399" }),
        refusal: { code: 400, response: { message: "Invalid IBAN" } },
      },
    ]);
    await verify({
      read,
      before: { issuers: new Set([current, branch]), events: new Set() },
      refused: input("owner", {}),
      refusal: {
        code: 400,
        response: {
          code: "vat_payer_requires_vat_id",
          message: "A VAT payer needs a VAT ID",
          hint: "Set vatId together with vatPayer: true, or set vatPayer: false for an issuer who does not charge VAT.",
        },
      },
      retry: () => input("owner", { vatId }),
      replay: "stored-response",
      seededIds: [current.id, branch.id],
      createdResponse: {
        idKey: "id",
        expected: (id) => ({ id, isDefault: false }),
      },
      created: (id) => ({
        issuers: new Set([
          current,
          branch,
          {
            id,
            legalName,
            isDefault: false,
            vatPayer: true,
            vatId,
            iban: "CZ6508000000192000145399",
          },
        ]),
        events: new Set([
          {
            userId: actors.people.owner.userId,
            action: AUDIT_ACTION.CREATE,
            resourceType: AUDIT_RESOURCE_TYPE.SELLER_PROFILE,
            resourceId: id,
          },
        ]),
      }),
    });
  },
);
