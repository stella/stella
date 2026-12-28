import { panic } from "better-result";

import { featureEnrolments, sellerProfiles } from "@/api/db/schema";
import { createSafeDb, createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import previewDraft from "@/api/handlers/number-series/draft/preview";
import { isHttpStatusResponse } from "@/api/http/status";
import { createSafeId } from "@/api/lib/branded-types";
import { runWithMeasuredQueryCounter } from "@/api/lib/db-query-counter";
import {
  createTestHandlerContext,
  NO_AUDIT,
  NO_DB,
} from "@/api/tests/helpers/handler-context";

import type { seedMemberBillingScaling } from "./member-billing-access";

type OrganizationFixture = Awaited<ReturnType<typeof seedMemberBillingScaling>>;

/** The sellers one series for all sellers would number. */
export const seedNumberSeriesPreviewScaling = async (
  { db, organizationId, actorUserId }: OrganizationFixture,
  size: number,
) => {
  await db.insert(featureEnrolments).values({
    organizationId,
    userId: actorUserId,
    featureId: "time-billing",
  });
  const database = markRlsDatabase(db);
  await createScopedDb(
    database,
    [],
    organizationId,
    actorUserId,
  )(
    async (tx) =>
      await tx.insert(sellerProfiles).values(
        Array.from({ length: size }, (_, index) => ({
          id: createSafeId<"sellerProfile">(),
          organizationId,
          legalName: `Seller ${String(index)}`,
          defaultCurrency: "EUR",
        })),
      ),
  );
  return {
    context: {
      safeDb: createSafeDb(database, [], organizationId, actorUserId),
      scopedDb: NO_DB,
      user: { id: actorUserId },
      session: { activeOrganizationId: organizationId },
    },
  };
};

type Fixture = Awaited<ReturnType<typeof seedNumberSeriesPreviewScaling>>;

export const numberSeriesPreviewScalingScenario = {
  name: "preview the next number of an unsaved series for all sellers",
  definition: previewDraft,
  measure: async ({ context }: Fixture) =>
    await runWithMeasuredQueryCounter(async (counter) => {
      const response = await previewDraft.handler(
        createTestHandlerContext<Parameters<typeof previewDraft.handler>[0]>({
          ...context,
          audit: NO_AUDIT,
          query: { documentType: "invoice", pattern: "INV-{SEQ}", padding: 3 },
        }),
      );
      if (isHttpStatusResponse(response) || response.number !== "INV-001") {
        return panic("Number preview scaling requires the first number");
      }
      return {
        statements: counter.count,
        transactionRoundTrips: counter.transactions,
        responseBytes: Buffer.byteLength(JSON.stringify(response)),
        rows: 1,
      };
    }),
};
