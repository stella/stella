import archiveRate from "@/api/handlers/vat-rates/archive";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { vatRateSettings } from "@/api/tests/helpers/billing-settings-workflow";
import {
  billingActors,
  expectRefusals,
  FORBIDDEN,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  archiveRate,
  "an archived VAT rate is no longer offered while the other rate stays, and only the firm's own administrator can archive it",
  async (verify, fixture) => {
    const actors = await billingActors(fixture);
    const {
      standard: target,
      reduced: kept,
      read,
    } = await vatRateSettings(actors);
    const input = (by: keyof typeof actors.people) =>
      actors.request(archiveRate, {
        by,
        method: "POST",
        route: "/v1/vat-rates/:vatRateId/archive",
        params: { vatRateId: target.id },
      });
    const missing = { code: 404, response: { message: "VAT rate not found" } };
    await expectRefusals(archiveRate, read, [
      { input: input("intern"), refusal: FORBIDDEN },
    ]);
    await verify({
      read,
      before: { rates: new Set([target, kept]), events: new Set() },
      refused: input("stranger"),
      refusal: missing,
      retry: () => input("owner"),
      replay: missing,
      success: { id: target.id, archived: true },
      after: {
        rates: new Set([kept]),
        events: new Set([
          {
            userId: actors.people.owner.userId,
            action: AUDIT_ACTION.DELETE,
            resourceType: AUDIT_RESOURCE_TYPE.VAT_RATE,
            resourceId: target.id,
          },
        ]),
      },
    });
  },
);
