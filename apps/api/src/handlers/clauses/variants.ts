import { panic, Result } from "better-result";
import { and, eq, inArray, sql } from "drizzle-orm";
import * as v from "valibot";

import type { SafeDb } from "@/api/db/safe-db";
import { resultTx } from "@/api/db/safe-db";
import { clauseVariants } from "@/api/db/schema";
import type { AuditRecorder, FieldDiffs } from "@/api/lib/audit-log";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { clauseBodySchema } from "@/api/lib/clauses/body-schema";
import { validateClauseBodyDirectives } from "@/api/lib/clauses/clause-directives";
import { defaultVarcharSchema } from "@/api/lib/custom-schema";
import {
  lockClauseVariantForEdit,
  lockClauseVariantsForMove,
} from "@/api/lib/db/aggregate-lock";
import { singleDeletedRow } from "@/api/lib/db/single-deletion";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { expectedUpdatedAtSchema } from "@/api/lib/optimistic-concurrency";
import { pickDefined } from "@/api/lib/pick-defined";
import type {
  UnbackedProjectionKeys,
  UnprojectedColumns,
} from "@/api/lib/projection-totality";
import { sqlCaseFragment } from "@/api/lib/sql-case-expression";
import { enforceWritePrecondition } from "@/api/lib/write-contract/write-contract";

import { insertClauseVariants } from "./variant-insert";
import { clauseVariantReadLimit } from "./variant-read";

// ── Schemas ─────────────────────────────────────────

export const createVariantBodySchema = v.object({
  label: defaultVarcharSchema,
  body: clauseBodySchema,
});

export const updateVariantBodySchema = v.object({
  expectedUpdatedAt: expectedUpdatedAtSchema,
  label: v.exactOptional(defaultVarcharSchema),
  body: v.exactOptional(clauseBodySchema),
  /** The variant's new place among the clause's variants, counted from 0. */
  sortOrder: v.exactOptional(v.pipe(v.number(), v.integer(), v.minValue(0))),
});

type CreateVariantBody = v.InferOutput<typeof createVariantBodySchema>;
type UpdateVariantBody = v.InferOutput<typeof updateVariantBodySchema>;

// ── Helpers ─────────────────────────────────────────

const verifyClauseOwnership = async (
  safeDb: SafeDb,
  clauseId: SafeId<"clause">,
  organizationId: SafeId<"organization">,
) => {
  const result = await safeDb((tx) =>
    tx.query.clauses.findFirst({
      where: {
        id: { eq: clauseId },
        organizationId: { eq: organizationId },
      },
      columns: { id: true },
    }),
  );

  return result;
};

// ── List ────────────────────────────────────────────

const CLAUSE_VARIANT_LIST_COLUMNS = {
  id: true,
  label: true,
  body: true,
  sortOrder: true,
  createdAt: true,
  updatedAt: true,
} as const;

type ClauseVariantRow = typeof clauseVariants.$inferSelect;

const UNPROJECTED_CLAUSE_VARIANT_COLUMNS = [
  // The active organization and the clause in the request scope every row.
  "organizationId",
  "clauseId",
] as const satisfies readonly (keyof ClauseVariantRow)[];

type MissingClauseVariantColumn = UnprojectedColumns<
  ClauseVariantRow,
  typeof CLAUSE_VARIANT_LIST_COLUMNS,
  (typeof UNPROJECTED_CLAUSE_VARIANT_COLUMNS)[number]
>;
type UnexpectedClauseVariantColumn = UnbackedProjectionKeys<
  ClauseVariantRow,
  typeof CLAUSE_VARIANT_LIST_COLUMNS,
  (typeof UNPROJECTED_CLAUSE_VARIANT_COLUMNS)[number]
>;

true satisfies MissingClauseVariantColumn extends never ? true : never;
true satisfies UnexpectedClauseVariantColumn extends never ? true : never;

type ListVariantsProps = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  clauseId: SafeId<"clause">;
};

export const listVariantsHandler = async function* ({
  safeDb,
  organizationId,
  clauseId,
}: ListVariantsProps) {
  const clauseResult = await verifyClauseOwnership(
    safeDb,
    clauseId,
    organizationId,
  );

  if (Result.isError(clauseResult)) {
    return yield* Result.err(clauseResult.error);
  }

  if (!clauseResult.value) {
    return Result.err(
      new HandlerError({ status: 404, message: "Clause not found" }),
    );
  }

  const result = yield* Result.await(
    safeDb(async (tx) => {
      const limit = await clauseVariantReadLimit({
        tx,
        organizationId,
        clauseId,
      });
      return await tx.query.clauseVariants.findMany({
        where: {
          clauseId: { eq: clauseId },
          organizationId: { eq: organizationId },
        },
        columns: CLAUSE_VARIANT_LIST_COLUMNS,
        orderBy: { sortOrder: "asc", createdAt: "asc", id: "asc" },
        limit,
      });
    }),
  );

  return Result.ok({ variants: result });
};

// ── Create ──────────────────────────────────────────

type CreateVariantProps = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  clauseId: SafeId<"clause">;
  body: CreateVariantBody;
  recordAuditEvent: AuditRecorder;
};

export const createVariantHandler = async function* ({
  safeDb,
  organizationId,
  clauseId,
  body,
  recordAuditEvent,
}: CreateVariantProps) {
  yield* validateClauseBodyDirectives(body.body);

  const inserted = yield* Result.await(
    resultTx(
      safeDb,
      async (tx) =>
        await insertClauseVariants({
          tx,
          organizationId,
          variants: [{ clauseId, label: body.label, body: body.body }],
          recordAuditEvent,
        }),
    ),
  );
  const row = inserted.at(0);
  if (!row) {
    panic("Failed to create clause variant");
  }

  return Result.ok({
    id: row.id,
    label: row.label,
    sortOrder: row.sortOrder,
    createdAt: row.createdAt,
  });
};

// ── Update ──────────────────────────────────────────

type VariantPosition = Pick<
  typeof clauseVariants.$inferSelect,
  "id" | "sortOrder"
>;

type MoveVariantOptions = {
  /** The clause's variants in the order they are listed. */
  listed: readonly VariantPosition[];
  variantId: SafeId<"clauseVariant">;
  place: number;
};

/**
 * Numbers a clause's variants by their place once the variant has moved, so
 * variants that shared a position get one each. A place past the end is last.
 */
export const moveVariant = ({
  listed,
  variantId,
  place,
}: MoveVariantOptions) => {
  const moved = listed.filter(({ id }) => id === variantId);
  const others = listed.filter(({ id }) => id !== variantId);
  return [...others.slice(0, place), ...moved, ...others.slice(place)].map(
    ({ id, sortOrder }, index) => ({ id, old: sortOrder, new: index }),
  );
};

type UpdateVariantProps = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  clauseId: SafeId<"clause">;
  variantId: SafeId<"clauseVariant">;
  body: UpdateVariantBody;
  recordAuditEvent: AuditRecorder;
};

export const updateVariantHandler = async function* ({
  safeDb,
  organizationId,
  clauseId,
  variantId,
  body,
  recordAuditEvent,
}: UpdateVariantProps) {
  if (body.body !== undefined) {
    yield* validateClauseBodyDirectives(body.body);
  }

  const clauseResult = await verifyClauseOwnership(
    safeDb,
    clauseId,
    organizationId,
  );

  if (Result.isError(clauseResult)) {
    return yield* Result.err(clauseResult.error);
  }

  if (!clauseResult.value) {
    return Result.err(
      new HandlerError({ status: 404, message: "Clause not found" }),
    );
  }

  const updated = yield* Result.await(
    safeDb(async (tx) => {
      const { sortOrder: place } = body;
      const locked =
        place === undefined
          ? await lockClauseVariantForEdit({
              tx,
              organizationId,
              clauseId,
              variantId,
            })
          : await lockClauseVariantsForMove({
              tx,
              organizationId,
              clauseId,
              limit: await clauseVariantReadLimit({
                tx,
                organizationId,
                clauseId,
              }),
            });
      const existing = locked.rows.find(({ id }) => id === variantId);
      if (!existing) {
        return null;
      }

      const conflict = enforceWritePrecondition({
        type: "updatedAt",
        field: "expectedUpdatedAt",
        resource: "Clause variant",
        expectedUpdatedAt: body.expectedUpdatedAt,
        storedUpdatedAt: existing.updatedAt,
        recovery: "editor",
      });
      if (conflict) {
        return { conflict };
      }
      const positions =
        place === undefined
          ? []
          : moveVariant({ listed: locked.rows, variantId, place });
      const position = positions.find(({ id }) => id === variantId);
      const displaced = positions.filter(
        (row) => row.id !== variantId && row.old !== row.new,
      );
      const updates = {
        ...pickDefined(body, ["label", "body"]),
        ...(position && { sortOrder: position.new }),
        updatedAt: new Date(),
      };
      if (displaced.length > 0) {
        await tx
          .update(clauseVariants)
          .set({
            sortOrder: sqlCaseFragment({
              branches: displaced.map(
                (row) =>
                  sql`when ${clauseVariants.id} = ${row.id} then ${row.new}::integer`,
              ),
              fallback: sql`${clauseVariants.sortOrder}`,
            }),
            updatedAt: updates.updatedAt,
          })
          .where(
            locked.where(
              inArray(
                clauseVariants.id,
                displaced.map(({ id }) => id),
              ),
            ),
          );
      }
      const [row] = await tx
        .update(clauseVariants)
        .set(updates)
        .where(
          locked.where(
            and(
              eq(clauseVariants.id, variantId),
              eq(clauseVariants.organizationId, organizationId),
              eq(clauseVariants.clauseId, clauseId),
            ),
          ),
        )
        .returning({
          id: clauseVariants.id,
          label: clauseVariants.label,
          sortOrder: clauseVariants.sortOrder,
          updatedAt: clauseVariants.updatedAt,
        });

      if (!row) {
        return panic("Locked clause variant was not updated");
      }
      const changes: FieldDiffs = {};
      addFieldDiff(changes, "label", existing.label, updates.label);
      addFieldDiff(changes, "body", existing.body, updates.body);
      addFieldDiff(changes, "sortOrder", existing.sortOrder, updates.sortOrder);

      await recordAuditEvent(
        tx,
        [
          { id: variantId, changes },
          ...displaced.map(({ id, ...sortOrder }) => ({
            id,
            changes: { sortOrder },
          })),
        ].map((event) => ({
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.CLAUSE_VARIANT,
          resourceId: event.id,
          changes: event.changes,
        })),
      );

      return row;
    }),
  );

  if (!updated) {
    return Result.err(
      new HandlerError({ status: 404, message: "Variant not found" }),
    );
  }

  if ("conflict" in updated) {
    return Result.err(updated.conflict);
  }
  return Result.ok(updated);
};

const addFieldDiff = (
  changes: FieldDiffs,
  key: string,
  oldValue: unknown,
  newValue: unknown,
): void => {
  if (newValue !== undefined && oldValue !== newValue) {
    changes[key] = { old: oldValue ?? null, new: newValue };
  }
};

// ── Delete ──────────────────────────────────────────

type DeleteVariantProps = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  clauseId: SafeId<"clause">;
  variantId: SafeId<"clauseVariant">;
  recordAuditEvent: AuditRecorder;
};

export const deleteVariantHandler = async function* ({
  safeDb,
  organizationId,
  clauseId,
  variantId,
  recordAuditEvent,
}: DeleteVariantProps) {
  const deleted = yield* Result.await(
    safeDb(async (tx) => {
      const removed = singleDeletedRow(
        await tx
          .delete(clauseVariants)
          .where(
            and(
              eq(clauseVariants.id, variantId),
              eq(clauseVariants.clauseId, clauseId),
              eq(clauseVariants.organizationId, organizationId),
            ),
          )
          .returning({
            id: clauseVariants.id,
            clauseId: clauseVariants.clauseId,
            label: clauseVariants.label,
          }),
        variantId,
      );
      if (!removed) {
        return false;
      }
      const { id, ...old } = removed;
      await recordAuditEvent(tx, {
        action: AUDIT_ACTION.DELETE,
        resourceType: AUDIT_RESOURCE_TYPE.CLAUSE_VARIANT,
        resourceId: id,
        changes: { deleted: { old, new: null } },
      });
      return true;
    }),
  );
  if (!deleted) {
    // The composite foreign key scopes the deletion. Distinguish a missing
    // parent only when no variant matched.
    const parent = yield* Result.await(
      verifyClauseOwnership(safeDb, clauseId, organizationId),
    );
    if (!parent) {
      return Result.err(
        new HandlerError({
          status: 404,
          code: "clause_not_found",
          message: "Clause not found",
        }),
      );
    }
    return Result.err(
      new HandlerError({
        status: 404,
        code: "clause_variant_not_found",
        message: "Variant not found",
      }),
    );
  }
  return Result.ok({});
};
