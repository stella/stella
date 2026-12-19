import { eq, inArray } from "drizzle-orm";

import { rateEntries, rateTables } from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import { cents } from "@/api/lib/money";
import {
  type BillingWorkflow,
  withBillingWorkflow,
} from "@/api/tests/helpers/billing-workflow";

type Surface = "rates" | "rate-cards";
const seedRates = async (
  {
    db,
    context,
    organizationId,
    workspaceId,
    scopedRead,
    readEvents,
    userId,
  }: BillingWorkflow,
  surface: Surface,
) => {
  const scope = surface === "rates" ? "matter" : "organization";
  const matter = scope === "matter" ? workspaceId : null;
  const primary = {
    id: createSafeId<"rateTable">(),
    name: "Default",
    isDefault: true,
    currency: "EUR",
  };
  const secondary = {
    id: createSafeId<"rateTable">(),
    name: "Review",
    isDefault: false,
    currency: "EUR",
  };
  await db.insert(rateTables).values([
    { ...primary, organizationId, workspaceId: matter, scope },
    { ...secondary, organizationId, workspaceId: matter, scope },
  ]);
  const fallback = {
    id: createSafeId<"rateEntry">(),
    rateTableId: primary.id,
    hourlyRate: cents(15_000),
  };
  const line = {
    id: createSafeId<"rateEntry">(),
    rateTableId: secondary.id,
    hourlyRate: cents(24_000),
  };
  const sibling = {
    id: createSafeId<"rateEntry">(),
    rateTableId: secondary.id,
    hourlyRate: cents(19_000),
  };
  await db.insert(rateEntries).values(
    [fallback, line, sibling].map((entry) => ({
      ...entry,
      workspaceId: matter,
      effectiveFrom: "2026-01-01",
      userId: entry === line ? userId : null,
    })),
  );
  const tableIds = [primary.id, secondary.id];
  const read = async () =>
    await scopedRead(async (tx) => ({
      tables: new Set(
        await tx
          .select({
            id: rateTables.id,
            name: rateTables.name,
            isDefault: rateTables.isDefault,
            currency: rateTables.currency,
          })
          .from(rateTables)
          .where(eq(rateTables.organizationId, organizationId)),
      ),
      lines: new Set(
        await tx
          .select({
            id: rateEntries.id,
            rateTableId: rateEntries.rateTableId,
            hourlyRate: rateEntries.hourlyRate,
          })
          .from(rateEntries)
          .where(inArray(rateEntries.rateTableId, tableIds)),
      ),
      events: await readEvents(tx),
    }));
  const before = {
    tables: new Set([primary, secondary]),
    lines: new Set([fallback, line, sibling]),
    events: [],
  };
  return {
    read,
    before,
    primary,
    secondary,
    line,
    sibling,
    fallback,
    userId,
    context,
    workspaceId,
  };
};

export const withRateRemovalWorkflow = async (
  databaseUrl: string,
  run: (fixture: Awaited<ReturnType<typeof seedRates>>) => Promise<void>,
  surface: Surface,
) =>
  await withBillingWorkflow(
    databaseUrl,
    surface,
    async (fixture) => await run(await seedRates(fixture, surface)),
  );
