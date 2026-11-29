import type { Err } from "better-result";
import { panic, Result } from "better-result";
import { and, desc, eq, gte, inArray, isNull, lte, or } from "drizzle-orm";

import type { RateTableScope } from "@stll/api-contract/billing";
import { ORGANIZATION_ROLE_NAMES } from "@stll/auth-model";

import { member } from "@/api/db/auth-schema";
import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import {
  billingCodes,
  rateEntries,
  rateTables,
  workspaces,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { LIMITS } from "@/api/lib/limits";

import {
  indexRateEntries,
  selectEffectiveRateAcrossTables,
} from "./rate-selection";
import { rateTableOwnerOf } from "./rate-table-owner";

type RateLookup = {
  dateWorked: string;
  activityCode?: string | null | undefined;
  userId: SafeId<"user">;
};

/** A resolved rate and the owner of the table that priced it. */
export type ResolvedRate = {
  hourlyRate: number;
  currency: string;
  source: RateTableScope;
};

export const rateLookupKey = ({
  dateWorked,
  userId,
  activityCode,
}: RateLookup) => `${userId}:${dateWorked}:${activityCode ?? ""}`;

type WorkspaceRateLookup = RateLookup & { workspaceId: SafeId<"workspace"> };

export const workspaceRateLookupKey = ({
  workspaceId,
  ...lookup
}: WorkspaceRateLookup) => `${workspaceId}:${rateLookupKey(lookup)}`;

type DefaultRateTable = {
  id: SafeId<"rateTable">;
  scope: RateTableScope;
  currency: string;
};

/**
 * Each matter's candidate default tables, most specific owner first: the
 * matter's own, then its client's, then the firm's.
 */
const readCandidateTables = async (
  tx: Transaction,
  workspaceIds: readonly SafeId<"workspace">[],
) => {
  const matters = await tx
    .select({
      id: workspaces.id,
      organizationId: workspaces.organizationId,
      clientId: workspaces.clientId,
    })
    .from(workspaces)
    .where(inArray(workspaces.id, [...workspaceIds]))
    .limit(workspaceIds.length);
  const organizationIds = [
    ...new Set(matters.map((matter) => matter.organizationId)),
  ];
  const clientIds = [
    ...new Set(
      matters.flatMap((matter) =>
        matter.clientId === null ? [] : [matter.clientId],
      ),
    ),
  ];
  const ownerConditions = [
    and(
      eq(rateTables.scope, "matter"),
      inArray(rateTables.workspaceId, [...workspaceIds]),
    ),
  ];
  if (organizationIds.length > 0) {
    ownerConditions.push(
      and(
        eq(rateTables.scope, "organization"),
        isNull(rateTables.workspaceId),
        isNull(rateTables.clientId),
        inArray(rateTables.organizationId, organizationIds),
      ),
    );
  }
  if (clientIds.length > 0) {
    ownerConditions.push(
      and(
        eq(rateTables.scope, "client"),
        isNull(rateTables.workspaceId),
        inArray(rateTables.clientId, clientIds),
        inArray(rateTables.organizationId, organizationIds),
      ),
    );
  }
  const defaults = await tx
    .select({
      id: rateTables.id,
      organizationId: rateTables.organizationId,
      scope: rateTables.scope,
      workspaceId: rateTables.workspaceId,
      clientId: rateTables.clientId,
      currency: rateTables.currency,
    })
    .from(rateTables)
    .where(and(eq(rateTables.isDefault, true), or(...ownerConditions)))
    .limit(workspaceIds.length + organizationIds.length + clientIds.length);

  const byMatter = new Map<SafeId<"workspace">, DefaultRateTable>();
  const byClient = new Map<SafeId<"contact">, DefaultRateTable>();
  const byOrganization = new Map<SafeId<"organization">, DefaultRateTable>();
  for (const row of defaults) {
    const table = { id: row.id, scope: row.scope, currency: row.currency };
    const owner = rateTableOwnerOf(row);
    switch (owner.scope) {
      case "matter":
        byMatter.set(owner.workspaceId, table);
        break;
      case "client":
        byClient.set(owner.clientId, table);
        break;
      case "organization":
        byOrganization.set(row.organizationId, table);
        break;
      default:
        owner satisfies never;
        panic("Unknown rate table scope");
    }
  }

  const candidates = new Map<
    SafeId<"workspace">,
    { organizationId: SafeId<"organization">; tables: DefaultRateTable[] }
  >();
  for (const matter of matters) {
    const tables = [
      byMatter.get(matter.id),
      matter.clientId === null ? undefined : byClient.get(matter.clientId),
      byOrganization.get(matter.organizationId),
    ].filter((table) => table !== undefined);
    if (tables.length > 0) {
      candidates.set(matter.id, {
        organizationId: matter.organizationId,
        tables,
      });
    }
  }
  return candidates;
};

/** Resolves authorized matters against one transaction's rate-table snapshot. */
export const resolveWorkspaceRatesInTransaction = async ({
  tx,
  lookups,
}: {
  tx: Transaction;
  lookups: readonly WorkspaceRateLookup[];
}) => {
  const resolved = new Map<string, ResolvedRate>();
  if (lookups.length === 0) {
    return resolved;
  }
  const workspaceIds = [
    ...new Set(lookups.map((lookup) => lookup.workspaceId)),
  ];
  const candidates = await readCandidateTables(tx, workspaceIds);
  if (candidates.size === 0) {
    return resolved;
  }
  const defaultTables = new Map(
    [...candidates.values()].flatMap(({ tables }) =>
      tables.map((table) => [table.id, table] as const),
    ),
  );
  const organizationIds = [
    ...new Set(
      [...candidates.values()].map((candidate) => candidate.organizationId),
    ),
  ];
  const firstLookup = lookups.at(0) ?? panic("Missing rate lookup");
  const uniqueUsers = new Set<SafeId<"user">>();
  let earliestDate = firstLookup.dateWorked;
  let latestDate = firstLookup.dateWorked;
  for (const lookup of lookups) {
    uniqueUsers.add(lookup.userId);
    if (lookup.dateWorked < earliestDate) {
      earliestDate = lookup.dateWorked;
    }
    if (lookup.dateWorked > latestDate) {
      latestDate = lookup.dateWorked;
    }
  }
  const memberships = await tx
    .select({
      organizationId: member.organizationId,
      userId: member.userId,
      role: member.role,
    })
    .from(member)
    .where(
      and(
        inArray(member.organizationId, organizationIds),
        inArray(member.userId, [...uniqueUsers]),
      ),
    )
    .limit(uniqueUsers.size * organizationIds.length);
  // A membership can name several roles in one comma-separated value. The
  // roles it holds are kept in canonical order, which is their precedence for
  // a role rate; a name outside the model selects no role rate, and the
  // member still resolves through person and table-default rates.
  const rolesByUser = new Map(
    memberships.map((membership) => {
      const held = new Set(
        membership.role.split(",").map((role) => role.trim()),
      );
      return [
        `${membership.organizationId}:${membership.userId}`,
        ORGANIZATION_ROLE_NAMES.filter((role) => held.has(role)),
      ] as const;
    }),
  );
  const entries = await tx
    .select({
      rateTableId: rateEntries.rateTableId,
      effectiveFrom: rateEntries.effectiveFrom,
      effectiveTo: rateEntries.effectiveTo,
      hourlyRate: rateEntries.hourlyRate,
      userId: rateEntries.userId,
      role: rateEntries.role,
      activityCode: billingCodes.code,
      activityCodeId: rateEntries.activityCodeId,
    })
    .from(rateEntries)
    .leftJoin(
      billingCodes,
      and(
        eq(billingCodes.id, rateEntries.activityCodeId),
        eq(billingCodes.type, "activity"),
        // A matter line may name its matter's code or a firm code; a firm or
        // client line only a firm code.
        or(
          eq(billingCodes.workspaceId, rateEntries.workspaceId),
          isNull(billingCodes.workspaceId),
        ),
      ),
    )
    .where(
      and(
        inArray(rateEntries.rateTableId, [...defaultTables.keys()]),
        lte(rateEntries.effectiveFrom, latestDate),
        or(
          isNull(rateEntries.effectiveTo),
          gte(rateEntries.effectiveTo, earliestDate),
        ),
        or(
          isNull(rateEntries.userId),
          inArray(rateEntries.userId, [...uniqueUsers]),
        ),
      ),
    )
    .orderBy(desc(rateEntries.effectiveFrom), desc(rateEntries.id))
    .limit(LIMITS.rateEntriesPerTable * defaultTables.size);

  for (const entry of entries) {
    if (entry.activityCodeId !== null && entry.activityCode === null) {
      panic("Rate activity must name an activity code its table may use");
    }
  }
  const indexedEntries = indexRateEntries(entries);

  for (const lookup of lookups) {
    const candidate = candidates.get(lookup.workspaceId);
    if (!candidate) {
      continue;
    }
    const roles = rolesByUser.get(
      `${candidate.organizationId}:${lookup.userId}`,
    );
    if (roles === undefined) {
      continue;
    }
    const entry = selectEffectiveRateAcrossTables({
      entries: indexedEntries,
      rateTableIds: candidate.tables.map(({ id }) => id),
      userId: lookup.userId,
      roles,
      activityCode: lookup.activityCode ?? null,
      dateWorked: lookup.dateWorked,
    });
    if (entry) {
      const table =
        defaultTables.get(entry.rateTableId) ??
        panic("Selected rate line outside the candidate tables");
      resolved.set(workspaceRateLookupKey(lookup), {
        hourlyRate: entry.hourlyRate,
        currency: table.currency,
        source: table.scope,
      });
    }
  }

  return resolved;
};

/** Single-matter callers share the bulk resolver and retain their lookup keys. */
export const resolveRatesInTransaction = async ({
  tx,
  workspaceId,
  lookups,
}: {
  tx: Transaction;
  workspaceId: SafeId<"workspace">;
  lookups: readonly RateLookup[];
}) => {
  const rates = await resolveWorkspaceRatesInTransaction({
    tx,
    lookups: lookups.map((lookup) => ({ ...lookup, workspaceId })),
  });
  const resolved = new Map<string, ResolvedRate>();
  for (const lookup of lookups) {
    const rate = rates.get(workspaceRateLookupKey({ ...lookup, workspaceId }));
    if (rate) {
      resolved.set(rateLookupKey(lookup), rate);
    }
  }
  return resolved;
};

export const resolveRate = async function* ({
  safeDb,
  workspaceId,
  userId,
  dateWorked,
  activityCode,
}: {
  safeDb: SafeDb;
  workspaceId: SafeId<"workspace">;
  userId: SafeId<"user">;
  dateWorked: string;
  activityCode?: string | null | undefined;
}): AsyncGenerator<Err<never, SafeDbError>, ResolvedRate | null, unknown> {
  const rates = yield* Result.await(
    safeDb(
      async (tx) =>
        await resolveRatesInTransaction({
          lookups: [{ dateWorked, userId, activityCode }],
          tx,
          workspaceId,
        }),
    ),
  );
  return rates.get(rateLookupKey({ dateWorked, userId, activityCode })) ?? null;
};
