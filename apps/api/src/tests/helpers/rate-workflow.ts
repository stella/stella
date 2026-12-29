import { eq } from "drizzle-orm";

import { rateEntries, rateTables } from "@/api/db/schema";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import {
  rateLookupKey,
  resolveRatesInTransaction,
} from "@/api/lib/billing/rates";
import { createSafeId } from "@/api/lib/branded-types";
import { cents } from "@/api/lib/money";
import {
  type BillingWorkflow,
  withBillingWorkflow,
} from "@/api/tests/helpers/billing-workflow";

export const firstRateTerms = {
  name: "Standard",
  currency: "EUR",
  hourlyRate: 13_500,
  effectiveFrom: "2026-01-05",
};

export const withUnpricedMatter = async (
  databaseUrl: string,
  run: Parameters<typeof withBillingWorkflow>[2],
) => await withBillingWorkflow(databaseUrl, "rates", run);

type Surface = "rates" | "rate-cards";
const seedRates = async (
  {
    db,
    context,
    organizationId,
    workspaceId,
    scopedRead,
    readEvents,
    memberId,
    userId,
  }: BillingWorkflow,
  surface: Surface,
) => {
  const scope = surface === "rates" ? "matter" : "organization";
  const matter = scope === "matter" ? workspaceId : null;
  const owner = { scope, workspaceId: matter, clientId: null } as const;
  const primary = {
    ...owner,
    id: createSafeId<"rateTable">(),
    name: "Default",
    isDefault: true,
    currency: "EUR",
  };
  const secondary = {
    ...owner,
    id: createSafeId<"rateTable">(),
    name: "Review",
    isDefault: false,
    currency: "EUR",
  };
  await db.insert(rateTables).values([
    { ...primary, organizationId },
    { ...secondary, organizationId },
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
  const read = async () =>
    await scopedRead(async (tx) => ({
      tables: new Set(
        await tx
          .select({
            id: rateTables.id,
            name: rateTables.name,
            scope: rateTables.scope,
            workspaceId: rateTables.workspaceId,
            clientId: rateTables.clientId,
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
          .innerJoin(rateTables, eq(rateEntries.rateTableId, rateTables.id))
          .where(eq(rateTables.organizationId, organizationId)),
      ),
      events: await readEvents(tx),
    }));
  const before = {
    tables: new Set([primary, secondary]),
    lines: new Set([fallback, line, sibling]),
    events: [],
  };
  const priced = async (lookups = [{ userId, dateWorked: "2026-02-01" }]) => {
    const snapshot = await read();
    const resolved = await scopedRead(
      async (tx) =>
        await resolveRatesInTransaction({ tx, workspaceId, lookups }),
    );
    return {
      ...snapshot,
      events: new Set(snapshot.events),
      rates: lookups.map((lookup) => resolved.get(rateLookupKey(lookup))),
    };
  };
  const standardRate = {
    hourlyRate: fallback.hourlyRate,
    currency: primary.currency,
    source: scope,
  };
  const initial = {
    ...before,
    events: new Set(),
    rates: [standardRate],
  };
  const work = [
    { userId, dateWorked: "2026-01-31" },
    { userId, dateWorked: "2026-02-01" },
    { userId, dateWorked: "2026-02-28" },
    { userId, dateWorked: "2026-03-01" },
    { userId: memberId, dateWorked: "2026-02-15" },
  ];
  const entryCreate = {
    read: async () => await priced(work),
    before: { ...initial, rates: work.map(() => standardRate) },
    refusal: {
      code: 400,
      response: {
        code: "rate_entry_overlap",
        message:
          "Date range overlaps with an existing entry for this person, role, or table default",
      },
    },
    seededIds: [...before.lines].map(({ id }) => id),
    created: (id: string) => {
      const february = {
        hourlyRate: cents(21_000),
        currency: "EUR",
        source: scope,
      };
      return {
        tables: before.tables,
        lines: new Set([
          ...before.lines,
          { id, rateTableId: primary.id, hourlyRate: february.hourlyRate },
        ]),
        events: new Set([
          { action: AUDIT_ACTION.CREATE, resourceId: id, userId },
        ]),
        rates: [standardRate, february, february, standardRate, standardRate],
      };
    },
  };
  const event = (resourceId: typeof primary.id | typeof line.id) => ({
    action: AUDIT_ACTION.UPDATE,
    resourceId,
    userId,
  });
  const tableEdit = {
    read: priced,
    before: initial,
    refusal: {
      code: 400,
      response: {
        code: "rate_table_default_required",
        message: "Cannot unset default: no other default rate table exists",
      },
    },
    success: { id: secondary.id },
    after: {
      tables: new Set([
        { ...primary, isDefault: false },
        { ...secondary, isDefault: true, currency: "JPY" },
      ]),
      lines: new Set([
        fallback,
        { ...line, hourlyRate: cents(240) },
        { ...sibling, hourlyRate: cents(190) },
      ]),
      events: new Set([event(primary.id), event(secondary.id)]),
      rates: [{ hourlyRate: 240, currency: "JPY", source: scope }],
    },
  };
  const entryEdit = {
    read: priced,
    before: initial,
    refusal: {
      code: 409,
      response: {
        code: "rate_table_currency_changed",
        hint: "List the rate tables again, then retry with the table's current currency.",
        message: "Rate table currency changed; reload and try again",
      },
    },
    success: { id: fallback.id },
    after: {
      tables: before.tables,
      lines: new Set([
        { ...fallback, hourlyRate: cents(17_500) },
        line,
        sibling,
      ]),
      events: new Set([event(fallback.id)]),
      rates: [{ hourlyRate: 17_500, currency: "EUR", source: scope }],
    },
  };
  const seedTableCreation = async () => {
    const neighbor = {
      id: createSafeId<"rateTable">(),
      scope: surface === "rates" ? "organization" : "matter",
      workspaceId: surface === "rates" ? null : workspaceId,
      clientId: null,
      name: "Separate default",
      currency: "GBP",
      isDefault: true,
    } as const;
    await db.insert(rateTables).values({ ...neighbor, organizationId });
    const tables = new Set([primary, secondary, neighbor]);
    return {
      read: async () => {
        const { rates, ...snapshot } = await priced();
        return { ...snapshot, rate: rates.at(0) };
      },
      before: {
        tables,
        lines: before.lines,
        events: new Set(),
        rate: initial.rates.at(0),
      },
      refusal: {
        code: 403,
        response: { code: "forbidden", message: "Forbidden" },
      },
      seededIds: [...tables].map(({ id }) => id),
      created: (id: string) => ({
        tables: new Set([
          { ...primary, isDefault: false },
          secondary,
          neighbor,
          {
            ...owner,
            id,
            name: "New default",
            currency: "USD",
            isDefault: true,
          },
        ]),
        lines: before.lines,
        events: new Set([
          event(primary.id),
          { action: AUDIT_ACTION.CREATE, resourceId: id, userId },
        ]),
        rate: undefined,
      }),
    };
  };
  return {
    seedTableCreation,
    tableEdit,
    entryEdit,
    entryCreate,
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

export const withRateWorkflow = async (
  databaseUrl: string,
  run: (fixture: Awaited<ReturnType<typeof seedRates>>) => Promise<void>,
  surface: Surface,
) =>
  await withBillingWorkflow(
    databaseUrl,
    surface,
    async (fixture) => await run(await seedRates(fixture, surface)),
  );
