import { and, eq, inArray, isNotNull, notExists, sql } from "drizzle-orm";

import { entities, fields, properties } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";

type MarkPropertiesFreshParams = {
  tx: Transaction;
  workspaceId: SafeId<"workspace">;
  propertyIds: readonly SafeId<"property">[];
  /** The version of each document the run read to its end. */
  readVersionIds: readonly SafeId<"entityVersion">[];
};

/**
 * Marks the given properties of a workspace fresh once a workflow run has
 * recomputed them for every document as it stands now: with a document, or a
 * current version, the run did not read, they stay as they are. One that
 * commits after this statement counts as added later. Property rows carry derived columns, so every write to
 * the table goes through this library; this one touches `status` only.
 */
export const markPropertiesFresh = async ({
  tx,
  workspaceId,
  propertyIds,
  readVersionIds,
}: MarkPropertiesFreshParams): Promise<void> => {
  if (propertyIds.length === 0) {
    return;
  }
  await tx
    .update(properties)
    .set({ status: "fresh" })
    .where(
      and(
        eq(properties.workspaceId, workspaceId),
        inArray(properties.id, [...propertyIds]),
        notExists(
          tx
            .select({ one: sql`1` })
            .from(entities)
            .where(
              and(
                eq(entities.workspaceId, workspaceId),
                eq(entities.kind, "document"),
                isNotNull(entities.currentVersionId),
                notExists(
                  tx
                    .select({ one: sql`1` })
                    .from(
                      sql`unnest(string_to_array(${readVersionIds.join(",")}, ',')::uuid[]) AS read_version(id)`,
                    )
                    .where(sql`read_version.id = ${entities.currentVersionId}`),
                ),
              ),
            ),
        ),
        notExists(
          tx
            .select({ one: sql`1` })
            .from(fields)
            .where(
              and(
                eq(fields.workspaceId, workspaceId),
                eq(fields.propertyId, properties.id),
                sql`${fields.content}->>'type' = 'pending'`,
              ),
            ),
        ),
      ),
    );
};
