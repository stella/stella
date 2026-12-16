import { Result } from "better-result";
import { and, desc, eq, lte, sql } from "drizzle-orm";
import * as v from "valibot";

import {
  searchHistoryEntries,
  searchHistoryOwners,
  searchHistoryTombstones,
} from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { searchHistoryAuditEvent } from "@/api/lib/audit-log";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import {
  pgTimestampCursorBoundary,
  pgTimestampCursorValue,
} from "@/api/lib/db-pagination";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";

import {
  holdSearchHistoryOwnerAccess,
  lockSearchHistoryOwner,
  searchHistoryReadIdentityPredicate,
} from "./entries";
import {
  assertSearchHistoryScope,
  searchHistoryScopeQuery,
} from "./scope-precondition";

const config = {
  effect: "write",
  contract: "patch",
  realtime: noResourceSetUpdates(
    "Personal history refreshes through the caller-owned query cache",
  ),
  query: searchHistoryScopeQuery,
  description:
    "Delete one entry from your own search history in the active organization. The entry is erased, not hidden; this cannot be undone. Take the id and scope from `search-history.list`. A changed sign-in scope rejects the request.",
  permissions: { searchHistory: ["delete"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    reason: "personal_history",
    consumesServices: false,
  },
  params: v.object({
    entryId: resourceIdSchema("searchHistoryEntry", {
      description: "The entry's `id` from `search-history.list`.",
    }),
  }),
  aggregateMutation: {
    type: "independent",
    reason:
      "Owner-serialized delete records an identity cutoff and erases the entry in one audited transaction.",
  },
} satisfies HandlerConfig;

const deleteSearchHistoryEntry = createSafeRootHandler(
  config,
  async function* ({ params, safeDb, session, user, query, recordAuditEvent }) {
    yield* assertSearchHistoryScope({
      query,
      userId: user.id,
      organizationId: session.activeOrganizationId,
    });
    const deleted = yield* Result.await(
      safeDb(async (tx) => {
        const owner = {
          organizationId: session.activeOrganizationId,
          userId: user.id,
        };
        await holdSearchHistoryOwnerAccess(tx, owner);
        await tx
          .insert(searchHistoryOwners)
          .values(owner)
          .onConflictDoNothing();
        await lockSearchHistoryOwner(tx, owner);

        const rows = await tx
          .delete(searchHistoryEntries)
          .where(
            and(
              eq(searchHistoryEntries.id, params.entryId),
              eq(
                searchHistoryEntries.organizationId,
                session.activeOrganizationId,
              ),
              eq(searchHistoryEntries.userId, user.id),
            ),
          )
          .returning({
            id: searchHistoryEntries.id,
            kind: searchHistoryEntries.kind,
            lookupKey: searchHistoryEntries.lookupKey,
            baseLookupKey: searchHistoryEntries.baseLookupKey,
            country: searchHistoryEntries.country,
          });
        const row = rows.at(0);
        if (!row) {
          return null;
        }
        const deletedLookupKey = row.baseLookupKey ?? row.lookupKey;
        // Delete every representation of the selected country's entry.
        await tx.delete(searchHistoryEntries).where(
          searchHistoryReadIdentityPredicate({
            entry: searchHistoryEntries,
            identity: {
              organizationId: session.activeOrganizationId,
              userId: user.id,
              kind: row.kind,
              country: row.country,
              baseLookupKey: row.baseLookupKey,
              lookupKey: row.lookupKey,
            },
          }),
        );
        await tx
          .insert(searchHistoryTombstones)
          .values({
            organizationId: session.activeOrganizationId,
            userId: user.id,
            kind: row.kind,
            lookupKey: deletedLookupKey,
            deletedAt: sql`date_trunc('milliseconds', clock_timestamp())`,
          })
          .onConflictDoUpdate({
            target: [
              searchHistoryTombstones.organizationId,
              searchHistoryTombstones.userId,
              searchHistoryTombstones.kind,
              searchHistoryTombstones.lookupKey,
            ],
            set: {
              deletedAt: sql`GREATEST(${searchHistoryTombstones.deletedAt}, excluded.deleted_at)`,
            },
          });
        const retained = await tx
          .select({
            deletedAt: pgTimestampCursorValue(
              searchHistoryTombstones.deletedAt,
            ),
          })
          .from(searchHistoryTombstones)
          .where(
            and(
              eq(
                searchHistoryTombstones.organizationId,
                session.activeOrganizationId,
              ),
              eq(searchHistoryTombstones.userId, user.id),
            ),
          )
          .orderBy(
            desc(searchHistoryTombstones.deletedAt),
            desc(searchHistoryTombstones.kind),
            desc(searchHistoryTombstones.lookupKey),
          )
          .offset(LIMITS.searchHistoryTombstonesMax)
          .limit(1);
        const oldestExcess = retained.at(0);
        if (oldestExcess !== undefined) {
          const cutoff = {
            type: "pgTimestampCursor",
            value: oldestExcess.deletedAt,
            precision: "microseconds",
          } as const;
          // Retiring an identity must retain its ordering barrier for other devices.
          await tx
            .update(searchHistoryOwners)
            .set({
              tombstoneCutoffAt: sql`GREATEST(${searchHistoryOwners.tombstoneCutoffAt}, ${pgTimestampCursorBoundary(cutoff)})`,
            })
            .where(
              and(
                eq(
                  searchHistoryOwners.organizationId,
                  session.activeOrganizationId,
                ),
                eq(searchHistoryOwners.userId, user.id),
              ),
            );
          await tx
            .delete(searchHistoryTombstones)
            .where(
              and(
                eq(
                  searchHistoryTombstones.organizationId,
                  session.activeOrganizationId,
                ),
                eq(searchHistoryTombstones.userId, user.id),
                lte(
                  searchHistoryTombstones.deletedAt,
                  pgTimestampCursorBoundary(cutoff),
                ),
              ),
            );
        }
        await recordAuditEvent(
          tx,
          searchHistoryAuditEvent({
            resourceId: row.id,
            operation: "delete",
            entryCount: 1,
            kinds: [row.kind],
          }),
        );
        return { id: row.id };
      }),
    );
    if (!deleted) {
      return Result.err(
        new HandlerError({
          status: 404,
          message:
            "Search history entry not found: list your history with `search-history.list` for current ids.",
        }),
      );
    }
    return Result.ok({ id: deleted.id });
  },
);

export default deleteSearchHistoryEntry;
