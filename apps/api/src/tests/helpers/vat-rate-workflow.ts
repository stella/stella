import { eq } from "drizzle-orm";

import { vatRates } from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import {
  type BillingWorkflow,
  withBillingWorkflow,
} from "@/api/tests/helpers/billing-workflow";

const seedRatePeriods = async ({
  scopedRead,
  organizationId,
  readEvents,
}: BillingWorkflow) => {
  const target = {
    id: createSafeId<"vatRate">(),
    code: "standard",
    name: "Standard",
    rateBps: 1900,
    validFrom: "2025-01-01",
    validTo: "2025-12-01",
  };
  const next = {
    ...target,
    id: createSafeId<"vatRate">(),
    rateBps: 2100,
    validFrom: "2026-01-01",
    validTo: null,
  };
  await scopedRead(async (tx) => {
    await tx
      .insert(vatRates)
      .values([target, next].map((row) => ({ ...row, organizationId })));
  });
  const read = async () =>
    await scopedRead(async (tx) => ({
      rates: new Set(
        await tx
          .select({
            id: vatRates.id,
            code: vatRates.code,
            name: vatRates.name,
            rateBps: vatRates.rateBps,
            validFrom: vatRates.validFrom,
            validTo: vatRates.validTo,
          })
          .from(vatRates)
          .where(eq(vatRates.organizationId, organizationId)),
      ),
      events: await readEvents(tx),
    }));
  return { target, next, read };
};

export const withRatePeriods = async (
  databaseUrl: string,
  run: (
    fixture: Awaited<ReturnType<typeof seedRatePeriods>> &
      Pick<BillingWorkflow, "context" | "userId">,
  ) => Promise<void>,
) =>
  await withBillingWorkflow(databaseUrl, "vat-rates", async (fixture) => {
    await run({
      context: fixture.context,
      userId: fixture.userId,
      ...(await seedRatePeriods(fixture)),
    });
  });
