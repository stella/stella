import { panic } from "better-result";
import { and, eq, inArray } from "drizzle-orm";

import type { SearchHistoryCountry } from "@stll/api-contract/search-history-identity";

import {
  auditLogs,
  searchHistoryCountryClears,
  searchHistoryEntries,
  searchHistoryOwners,
  searchHistoryTombstones,
} from "@/api/db/schema";
import { prepareSearchHistoryRows } from "@/api/handlers/search-history/entries";
import { AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import {
  type HistoryFixture,
  historyIdentity,
  withHistory,
} from "@/api/tests/helpers/search-history";

const seedRemoval = async (fixture: HistoryFixture) => {
  const { db, userId, otherUserId, organizationId, otherOrganizationId } =
    fixture;
  const owner = { userId, organizationId };
  const neighbors = [
    { ...owner, userId: otherUserId },
    { ...owner, organizationId: otherOrganizationId },
  ];
  await db.insert(searchHistoryOwners).values([owner, ...neighbors]);
  const unchangedOwners = neighbors.map((scope) => ({
    ...scope,
    clearedAt: null,
    legacyCutoff: false,
  }));
  const prepare = async (
    scope: typeof owner,
    query: string,
    country?: SearchHistoryCountry,
  ) => {
    const [row] = await prepareSearchHistoryRows(scope, [
      {
        entry: { kind: "search", query, country },
        usedAt: new Date("2026-01-02T03:04:05Z"),
      },
    ]);
    if (!row) {
      panic("Expected one prepared history entry");
    }
    return { ...row, id: createSafeId<"searchHistoryEntry">() };
  };
  const target = await prepare(owner, "Náhrada škody", "CZE");
  const sameCountry = await prepare(owner, "Nájem", "CZE");
  const legacy = await prepare(owner, "Výpověď");
  const otherCountry = await prepare(owner, "Kündigung", "AUT");
  const otherMember = await prepare(
    { ...owner, userId: otherUserId },
    "Náhrada škody",
    "CZE",
  );
  const elsewhere = await prepare(
    { ...owner, organizationId: otherOrganizationId },
    "Náhrada škody",
    "CZE",
  );
  const entries = [
    target,
    sameCountry,
    legacy,
    otherCountry,
    otherMember,
    elsewhere,
  ];
  await db.insert(searchHistoryEntries).values(entries);
  const survivorIds = [otherCountry.id, otherMember.id, elsewhere.id];
  const organizationIds = [organizationId, otherOrganizationId];
  // Read both organizations independently of the caller's visibility.
  const read = async () => ({
    ids: new Set(
      (
        await db
          .select({ id: searchHistoryEntries.id })
          .from(searchHistoryEntries)
          .where(inArray(searchHistoryEntries.organizationId, organizationIds))
      ).map(({ id }) => id),
    ),
    owners: new Set(
      (
        await db
          .select({
            organizationId: searchHistoryOwners.organizationId,
            userId: searchHistoryOwners.userId,
            clearedAt: searchHistoryOwners.clearedAt,
            legacyClearedAt: searchHistoryOwners.legacyClearedAt,
          })
          .from(searchHistoryOwners)
          .where(inArray(searchHistoryOwners.organizationId, organizationIds))
      ).map(({ legacyClearedAt, ...row }) => ({
        ...row,
        legacyCutoff: legacyClearedAt !== null,
      })),
    ),
    clears: await db
      .select({
        organizationId: searchHistoryCountryClears.organizationId,
        userId: searchHistoryCountryClears.userId,
        country: searchHistoryCountryClears.country,
      })
      .from(searchHistoryCountryClears)
      .where(
        inArray(searchHistoryCountryClears.organizationId, organizationIds),
      ),
    tombstones: await db
      .select({
        organizationId: searchHistoryTombstones.organizationId,
        userId: searchHistoryTombstones.userId,
        kind: searchHistoryTombstones.kind,
        lookupKey: searchHistoryTombstones.lookupKey,
      })
      .from(searchHistoryTombstones)
      .where(inArray(searchHistoryTombstones.organizationId, organizationIds)),
    events: await db
      .select({
        organizationId: auditLogs.organizationId,
        userId: auditLogs.userId,
        action: auditLogs.action,
        resourceId: auditLogs.resourceId,
        metadata: auditLogs.metadata,
      })
      .from(auditLogs)
      .where(
        and(
          inArray(auditLogs.organizationId, organizationIds),
          eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.SEARCH_HISTORY),
        ),
      ),
  });
  const before = {
    ids: new Set(entries.map(({ id }) => id)),
    owners: new Set([
      ...unchangedOwners,
      { ...owner, clearedAt: null, legacyCutoff: false },
    ]),
    clears: [],
    tombstones: [],
    events: [],
  };
  const context = {
    ...historyIdentity(fixture),
    memberRole: sessionMemberRole("member"),
  };
  return {
    read,
    before,
    context,
    owner,
    target,
    otherOrganizationId,
    otherMember,
    survivorIds,
    unchangedOwners,
  };
};
export const withHistoryRemoval = async (
  databaseUrl: string,
  run: (fixture: Awaited<ReturnType<typeof seedRemoval>>) => Promise<void>,
) =>
  await withHistory(
    databaseUrl,
    async (fixture) => await run(await seedRemoval(fixture)),
  );
