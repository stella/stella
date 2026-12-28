import * as v from "valibot";

import createRate from "@/api/handlers/vat-rates/create";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { vatRateSettings } from "@/api/tests/helpers/billing-settings-workflow";
import {
  billingActors,
  expectRefusals,
  FORBIDDEN,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  createRate,
  "a VAT rate for a later period is offered once beside the present ones, and a period another rate already covers is refused",
  async (verify, fixture) => {
    const actors = await billingActors(fixture);
    const { standard, reduced, read } = await vatRateSettings(actors);
    const luxury = {
      code: "luxury",
      rateBps: 2500,
      validFrom: "2027-01-01",
      validTo: null,
    };
    const input = (by: "intern" | "owner", code: string) =>
      actors.request(createRate, {
        by,
        method: "POST",
        route: "/v1/vat-rates",
        body: v.parse(createRate.config.body, {
          ...luxury,
          code,
          name: code,
        }),
      });
    await expectRefusals(createRate, read, [
      { input: input("intern", luxury.code), refusal: FORBIDDEN },
    ]);
    await verify({
      read,
      before: { rates: new Set([standard, reduced]), events: new Set() },
      refused: input("owner", standard.code),
      refusal: {
        code: 409,
        response: {
          message: "VAT rate validity overlaps an existing period",
        },
      },
      retry: () => input("owner", luxury.code),
      replay: "stored-response",
      seededIds: [standard.id, reduced.id],
      created: (id) => ({
        rates: new Set([standard, reduced, { id, ...luxury }]),
        events: new Set([
          {
            userId: actors.people.owner.userId,
            action: AUDIT_ACTION.CREATE,
            resourceType: AUDIT_RESOURCE_TYPE.VAT_RATE,
            resourceId: id,
          },
        ]),
      }),
    });
  },
);
