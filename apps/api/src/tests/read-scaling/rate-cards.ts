import { panic, Result } from "better-result";
import { inArray } from "drizzle-orm";

import type { SafeDb } from "@/api/db/safe-db";
import { billingCodes, rateEntries, rateTables } from "@/api/db/schema";
import listFirmBillingCodes from "@/api/handlers/billing-codes/firm/list";
import listRateCardEntries from "@/api/handlers/rates/cards/entries/list";
import listRateCards from "@/api/handlers/rates/cards/list";
import { HttpStatusResponse } from "@/api/http/status";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { runWithMeasuredQueryCounter } from "@/api/lib/db-query-counter";
import { cents } from "@/api/lib/money";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import {
  createTestHandlerContext,
  NO_AUDIT,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { enrolledTimeBillingSnapshot } from "@/api/tests/helpers/time-billing-enrolment";

/** The firm's cards, one card's lines and the firm's codes: fixed at every size. */
const RATE_CARD_SCALING_PAGE = 5;

type CardOptions = {
  organizationId: SafeId<"organization">;
  clientId: SafeId<"contact"> | null;
  index: number;
};

const card = ({ organizationId, clientId, index }: CardOptions) => ({
  id: createSafeId<"rateTable">(),
  organizationId,
  scope: clientId === null ? ("organization" as const) : ("client" as const),
  workspaceId: null,
  clientId,
  name: `Card ${String(index)}`,
  currency: "EUR",
  isDefault: false,
});

const line = (rateTableId: SafeId<"rateTable">, index: number) => ({
  id: createSafeId<"rateEntry">(),
  workspaceId: null,
  rateTableId,
  role: "member" as const,
  hourlyRate: cents(15_000 + index),
  effectiveFrom: `2026-01-${String((index % 28) + 1).padStart(2, "0")}`,
});

type CodeOptions = {
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace"> | null;
  index: number;
};

const code = ({ organizationId, workspaceId, index }: CodeOptions) => ({
  id: createSafeId<"billingCode">(),
  organizationId,
  scope: workspaceId === null ? ("organization" as const) : ("matter" as const),
  workspaceId,
  type: "activity" as const,
  code: `A${String(index).padStart(3, "0")}`,
  label: `Activity ${String(index)}`,
});

/**
 * The firm's five cards, five lines on the first and five firm codes, beside
 * `size` client cards and matter codes of the same firm and `size` cards,
 * lines and codes of another firm: rows the reads must not walk. Written to
 * the session's temporary tables (`createScalingTempTables`).
 */
export const seedRateCardScaling = async (db: GatedTestDb, size: number) => {
  const organizationId = mintAuthProviderId<"organization">();
  const otherOrganizationId = mintAuthProviderId<"organization">();
  const userId = mintAuthProviderId<"user">();
  const firmCards = Array.from({ length: RATE_CARD_SCALING_PAGE }, (_, index) =>
    card({ organizationId, clientId: null, index }),
  );
  const listedCard = firmCards.at(0) ?? panic("A firm card is required");
  const clientCards = Array.from({ length: size }, (_, index) =>
    card({ organizationId, clientId: createSafeId<"contact">(), index }),
  );
  const otherCards = Array.from({ length: size }, (_, index) =>
    card({ organizationId: otherOrganizationId, clientId: null, index }),
  );
  await db
    .insert(rateTables)
    .values([...firmCards, ...clientCards, ...otherCards]);
  await db
    .insert(rateEntries)
    .values([
      ...Array.from({ length: RATE_CARD_SCALING_PAGE }, (_, index) =>
        line(listedCard.id, index),
      ),
      ...clientCards.map(({ id }, index) => line(id, index)),
      ...otherCards.map(({ id }, index) => line(id, index)),
    ]);
  await db.insert(billingCodes).values([
    ...Array.from({ length: RATE_CARD_SCALING_PAGE }, (_, index) =>
      code({ organizationId, workspaceId: null, index }),
    ),
    ...Array.from({ length: size }, (_, index) =>
      code({
        organizationId,
        workspaceId: createSafeId<"workspace">(),
        index,
      }),
    ),
    ...Array.from({ length: size }, (_, index) =>
      code({ organizationId: otherOrganizationId, workspaceId: null, index }),
    ),
  ]);
  const safeDb: SafeDb = async (work) =>
    await Result.tryPromise(async () => await db.transaction(work));
  const organizationIds = [organizationId, otherOrganizationId];
  return {
    organizationId,
    userId,
    safeDb,
    listedCardId: listedCard.id,
    cleanup: async () => {
      await db
        .delete(rateEntries)
        .where(
          inArray(rateEntries.rateTableId, [
            ...firmCards.map(({ id }) => id),
            ...clientCards.map(({ id }) => id),
            ...otherCards.map(({ id }) => id),
          ]),
        );
      await db
        .delete(rateTables)
        .where(inArray(rateTables.organizationId, organizationIds));
      await db
        .delete(billingCodes)
        .where(inArray(billingCodes.organizationId, organizationIds));
    },
  };
};

type RateCardFixture = Awaited<ReturnType<typeof seedRateCardScaling>>;

const ownerContext = (
  fixture: RateCardFixture,
  request: { query: unknown; params?: unknown },
) =>
  createTestHandlerContext({
    audit: NO_AUDIT,
    safeDb: fixture.safeDb,
    scopedDb: NO_DB,
    user: { id: fixture.userId },
    featureAccessSnapshot: enrolledTimeBillingSnapshot({
      organizationId: fixture.organizationId,
      userId: fixture.userId,
    }),
    session: { activeOrganizationId: fixture.organizationId },
    memberRole: sessionMemberRole("owner"),
    ...request,
  });

const page = (response: { items: readonly unknown[] }) => ({
  responseBytes: Buffer.byteLength(JSON.stringify(response)),
  rows: response.items.length,
});

export const rateCardScalingScenarios = [
  {
    name: "firm rate cards",
    definition: listRateCards,
    measure: async (fixture: RateCardFixture) =>
      await runWithMeasuredQueryCounter(async (counter) => {
        const response = await listRateCards.handler(
          asTestRaw<Parameters<typeof listRateCards.handler>[0]>(
            ownerContext(fixture, {
              query: { scope: "organization", limit: RATE_CARD_SCALING_PAGE },
            }),
          ),
        );
        if (
          response instanceof HttpStatusResponse ||
          response.items.length !== RATE_CARD_SCALING_PAGE
        ) {
          return panic("Rate card scaling requires the firm's cards");
        }
        return {
          statements: counter.count,
          transactionRoundTrips: counter.transactions,
          ...page(response),
        };
      }),
  },
  {
    name: "firm rate card lines",
    definition: listRateCardEntries,
    measure: async (fixture: RateCardFixture) =>
      await runWithMeasuredQueryCounter(async (counter) => {
        const response = await listRateCardEntries.handler(
          asTestRaw<Parameters<typeof listRateCardEntries.handler>[0]>(
            ownerContext(fixture, {
              params: { rateTableId: fixture.listedCardId },
              query: { limit: RATE_CARD_SCALING_PAGE },
            }),
          ),
        );
        if (
          response instanceof HttpStatusResponse ||
          response.items.length !== RATE_CARD_SCALING_PAGE
        ) {
          return panic("Rate card line scaling requires the card's lines");
        }
        return {
          statements: counter.count,
          transactionRoundTrips: counter.transactions,
          ...page(response),
        };
      }),
  },
  {
    name: "firm billing codes",
    definition: listFirmBillingCodes,
    measure: async (fixture: RateCardFixture) =>
      await runWithMeasuredQueryCounter(async (counter) => {
        const response = await listFirmBillingCodes.handler(
          asTestRaw<Parameters<typeof listFirmBillingCodes.handler>[0]>(
            ownerContext(fixture, {
              query: { limit: RATE_CARD_SCALING_PAGE },
            }),
          ),
        );
        if (
          response instanceof HttpStatusResponse ||
          response.items.length !== RATE_CARD_SCALING_PAGE
        ) {
          return panic("Firm code scaling requires the firm's codes");
        }
        return {
          statements: counter.count,
          transactionRoundTrips: counter.transactions,
          ...page(response),
        };
      }),
  },
];
