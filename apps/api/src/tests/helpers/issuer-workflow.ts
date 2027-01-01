import { eq } from "drizzle-orm";

import {
  numberSeries,
  numberSeriesAllocations,
  numberSeriesCounters,
  sellerProfiles,
} from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import {
  type BillingWorkflow,
  withBillingWorkflow,
} from "@/api/tests/helpers/billing-workflow";
import { ISSUABLE_SELLER_PARTICULARS } from "@/api/tests/helpers/issuing-seller";

const seedIssuers = async ({ organizationId, scopedRead }: BillingWorkflow) => {
  const current = {
    id: createSafeId<"sellerProfile">(),
    legalName: "Kanzlei Rhein",
    isDefault: true,
    vatPayer: true,
    vatId: "DE123456789",
  };
  const target = {
    ...current,
    id: createSafeId<"sellerProfile">(),
    legalName: "Kanzlei Elbe",
    vatId: "DE987654321",
    isDefault: false,
  };
  await scopedRead(async (tx) => {
    await tx.insert(sellerProfiles).values(
      [current, target].map((profile) => ({
        ...ISSUABLE_SELLER_PARTICULARS,
        ...profile,
        organizationId,
        country: "DE",
        defaultCurrency: "EUR",
      })),
    );
  });
  return { current, target };
};

const seedSeries = async (fixture: BillingWorkflow) => {
  const { organizationId, scopedRead, context, readEvents, userId } = fixture;
  const issuers = await seedIssuers(fixture);
  const current = {
    id: createSafeId<"numberSeries">(),
    documentType: "invoice" as const,
    name: "Standard",
    pattern: "INV-{YYYY}-{SEQ}",
    padding: 3,
    sellerProfileId: issuers.current.id,
    isDefault: true,
  };
  const target = {
    ...current,
    id: createSafeId<"numberSeries">(),
    name: "Domestic",
    pattern: "DE-{YYYY}-{SEQ}",
    isDefault: false,
  };
  const others = [
    {
      ...current,
      id: createSafeId<"numberSeries">(),
      sellerProfileId: issuers.target.id,
    },
    { ...current, id: createSafeId<"numberSeries">(), sellerProfileId: null },
    {
      ...current,
      id: createSafeId<"numberSeries">(),
      documentType: "advance" as const,
    },
  ];
  const counter = { seriesId: target.id, periodKey: "DE-2026-", lastValue: 7 };
  const series = [current, target, ...others];
  await scopedRead(async (tx) => {
    await tx
      .insert(numberSeries)
      .values(series.map((row) => ({ ...row, organizationId })));
    await tx
      .insert(numberSeriesCounters)
      .values({ ...counter, organizationId });
    // The number the counter stands at was given out.
    await tx.insert(numberSeriesAllocations).values({
      organizationId,
      seriesId: target.id,
      documentType: target.documentType,
      number: "DE-2026-007",
      issuedAt: new Date("2026-06-01T10:00:00.000Z"),
    });
  });
  const read = async () =>
    await scopedRead(async (tx) => ({
      series: new Set(
        await tx
          .select({
            id: numberSeries.id,
            documentType: numberSeries.documentType,
            name: numberSeries.name,
            pattern: numberSeries.pattern,
            padding: numberSeries.padding,
            sellerProfileId: numberSeries.sellerProfileId,
            isDefault: numberSeries.isDefault,
          })
          .from(numberSeries)
          .where(eq(numberSeries.organizationId, organizationId)),
      ),
      counters: await tx
        .select({
          seriesId: numberSeriesCounters.seriesId,
          periodKey: numberSeriesCounters.periodKey,
          lastValue: numberSeriesCounters.lastValue,
        })
        .from(numberSeriesCounters)
        .where(eq(numberSeriesCounters.organizationId, organizationId)),
      events: await readEvents(tx),
    }));
  return {
    current,
    target,
    others,
    context,
    read,
    userId,
    before: { series: new Set(series), counters: [counter], events: [] },
  };
};

export const withIssuerSeries = async (
  databaseUrl: string,
  run: (fixture: Awaited<ReturnType<typeof seedSeries>>) => Promise<void>,
) =>
  await withBillingWorkflow(
    databaseUrl,
    "number-series",
    async (fixture) => await run(await seedSeries(fixture)),
  );

export const withIssuers = async (
  databaseUrl: string,
  run: (
    fixture: Pick<
      BillingWorkflow,
      "context" | "organizationId" | "userId" | "scopedRead"
    > &
      Awaited<ReturnType<typeof seedIssuers>> & {
        read: () => Promise<unknown>;
      },
  ) => Promise<void>,
) =>
  await withBillingWorkflow(databaseUrl, "seller-profiles", async (fixture) => {
    const { context, userId, scopedRead, organizationId, readEvents } = fixture;
    const { current, target } = await seedIssuers(fixture);
    const read = async () =>
      await scopedRead(async (tx) => ({
        issuers: new Set(
          await tx
            .select({
              id: sellerProfiles.id,
              legalName: sellerProfiles.legalName,
              isDefault: sellerProfiles.isDefault,
              vatPayer: sellerProfiles.vatPayer,
              vatId: sellerProfiles.vatId,
            })
            .from(sellerProfiles)
            .where(eq(sellerProfiles.organizationId, organizationId)),
        ),
        events: await readEvents(tx),
      }));
    await run({
      context,
      organizationId,
      userId,
      scopedRead,
      current,
      target,
      read,
    });
  });
