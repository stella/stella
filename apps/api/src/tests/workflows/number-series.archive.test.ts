import archiveSeries from "@/api/handlers/number-series/archive";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { numberSeriesSettings } from "@/api/tests/helpers/billing-settings-workflow";
import {
  billingActors,
  expectRefusals,
  FORBIDDEN,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  archiveSeries,
  "an archived number series is no longer offered, its default does not move to another series, and only the firm's own administrator can archive it",
  async (verify, fixture) => {
    const actors = await billingActors(fixture);
    const {
      current: target,
      spare: kept,
      read,
    } = await numberSeriesSettings(actors);
    const input = (by: keyof typeof actors.people) =>
      actors.request(archiveSeries, {
        by,
        method: "POST",
        route: "/v1/number-series/:numberSeriesId/archive",
        params: { numberSeriesId: target.id },
      });
    const missing = {
      code: 404,
      response: { message: "Number series not found" },
    };
    await expectRefusals(archiveSeries, read, [
      { input: input("intern"), refusal: FORBIDDEN },
    ]);
    await verify({
      read,
      before: { series: new Set([target, kept]), events: new Set() },
      refused: input("stranger"),
      refusal: missing,
      retry: () => input("owner"),
      replay: missing,
      success: { id: target.id, archived: true },
      after: {
        series: new Set([kept]),
        events: new Set([
          {
            userId: actors.people.owner.userId,
            action: AUDIT_ACTION.DELETE,
            resourceType: AUDIT_RESOURCE_TYPE.NUMBER_SERIES,
            resourceId: target.id,
          },
        ]),
      },
    });
  },
);
