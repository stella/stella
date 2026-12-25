import * as v from "valibot";

import { sellerProfiles } from "@/api/db/schema";
import createSeries from "@/api/handlers/number-series/create";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { numberSeriesSettings } from "@/api/tests/helpers/billing-settings-workflow";
import {
  billingActors,
  expectRefusals,
  FORBIDDEN,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  createSeries,
  "the first series of a new document type becomes its default once even when it is sent twice, leaves the invoice default alone, and another firm's issuer cannot be used",
  async (verify, fixture) => {
    const actors = await billingActors(fixture);
    const { people, request, testDb } = actors;
    const { current, spare, read } = await numberSeriesSettings(actors);
    const foreignIssuer = createSafeId<"sellerProfile">();
    await testDb.insert(sellerProfiles).values({
      id: foreignIssuer,
      organizationId: people.stranger.organizationId,
      legalName: "Kancelář Dunaj",
      defaultCurrency: "EUR",
    });
    const advance = {
      documentType: "advance",
      name: "Advances",
      pattern: "ADV-{YYYY}-{SEQ}",
      padding: 4,
    };
    const input = (by: "intern" | "owner", changes: object = {}) =>
      request(createSeries, {
        by,
        method: "POST",
        route: "/v1/number-series",
        body: v.parse(createSeries.config.body, { ...advance, ...changes }),
      });
    await expectRefusals(createSeries, read, [
      { input: input("intern"), refusal: FORBIDDEN },
    ]);
    await verify({
      read,
      before: { series: new Set([current, spare]), events: new Set() },
      refused: input("owner", { sellerProfileId: foreignIssuer }),
      refusal: {
        code: 404,
        response: { message: "Seller profile not found" },
      },
      retry: () => input("owner"),
      replay: "stored-response",
      seededIds: [current.id, spare.id],
      createdResponse: {
        idKey: "id",
        expected: (id) => ({ id, isDefault: true }),
      },
      created: (id) => ({
        series: new Set([current, spare, { id, ...advance, isDefault: true }]),
        events: new Set([
          {
            userId: people.owner.userId,
            action: AUDIT_ACTION.CREATE,
            resourceType: AUDIT_RESOURCE_TYPE.NUMBER_SERIES,
            resourceId: id,
          },
        ]),
      }),
    });
  },
);
