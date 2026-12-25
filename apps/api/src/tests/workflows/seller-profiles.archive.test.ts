import archiveIssuer from "@/api/handlers/seller-profiles/archive";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { issuerSettings } from "@/api/tests/helpers/billing-settings-workflow";
import {
  billingActors,
  expectRefusals,
  FORBIDDEN,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  archiveIssuer,
  "an archived issuer leaves the list of issuers, its default does not move to another one, and only the firm's own administrator can archive it",
  async (verify, fixture) => {
    const actors = await billingActors(fixture);
    const {
      current: target,
      branch: kept,
      read,
    } = await issuerSettings(actors);
    const input = (by: keyof typeof actors.people) =>
      actors.request(archiveIssuer, {
        by,
        method: "POST",
        route: "/v1/seller-profiles/:sellerProfileId/archive",
        params: { sellerProfileId: target.id },
      });
    const missing = {
      code: 404,
      response: { message: "Seller profile not found" },
    };
    await expectRefusals(archiveIssuer, read, [
      { input: input("intern"), refusal: FORBIDDEN },
    ]);
    await verify({
      read,
      before: { issuers: new Set([target, kept]), events: new Set() },
      refused: input("stranger"),
      refusal: missing,
      retry: () => input("owner"),
      replay: missing,
      success: { id: target.id, archived: true },
      after: {
        issuers: new Set([kept]),
        events: new Set([
          {
            userId: actors.people.owner.userId,
            action: AUDIT_ACTION.DELETE,
            resourceType: AUDIT_RESOURCE_TYPE.SELLER_PROFILE,
            resourceId: target.id,
          },
        ]),
      },
    });
  },
);
