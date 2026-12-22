import { Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { apiDateSchema } from "@stll/api-contract/api-date";
import { LIST_ITEM_TYPE } from "@stll/api-contract/entity-options";

import {
  entities,
  legalListFactDetails,
  legalListItems,
} from "@/api/db/schema";
import { legalListRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { FieldDiffs } from "@/api/lib/audit-log";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIST_VERIFICATION_FEATURE_ID } from "@/api/lib/feature-access/registry";
import {
  canonicalFactDate,
  FACT_CONFIDENCES,
  FACT_DATE_PRECISIONS,
  FACT_DETAIL_LIMITS,
  FACT_SCORING,
} from "@/api/lib/lists/fact-details";
import { LIST_VERIFICATION_ITEM_OPERATION } from "@/api/lib/lists/item-operations";
import type {
  UnbackedProjectionKeys,
  UnprojectedColumns,
} from "@/api/lib/projection-totality";

// `v.picklist` over the const tuples keeps the literal unions in the
// inferred body type, which the web client reads its types from.

// A detail left out keeps its stored value; null clears it.

const bodySchema = v.object({
  listId: resourceIdSchema("legalList"),
  itemEntityId: resourceIdSchema("entity"),
  occurredOn: v.exactOptional(
    v.nullable(
      v.object({
        date: apiDateSchema,
        precision: v.picklist(FACT_DATE_PRECISIONS),
      }),
    ),
  ),
  evidenceKind: v.exactOptional(
    v.nullable(
      v.pipe(
        v.string(),
        v.minLength(1),
        v.maxLength(FACT_DETAIL_LIMITS.EVIDENCE_KIND_MAX),
      ),
    ),
  ),
  medium: v.exactOptional(
    v.nullable(
      v.pipe(
        v.string(),
        v.minLength(1),
        v.maxLength(FACT_DETAIL_LIMITS.MEDIUM_MAX),
      ),
    ),
  ),
  confidence: v.exactOptional(v.nullable(v.picklist(FACT_CONFIDENCES))),
  interpretationNote: v.exactOptional(
    v.nullable(
      v.pipe(
        v.string(),
        v.minLength(1),
        v.maxLength(FACT_DETAIL_LIMITS.INTERPRETATION_NOTE_MAX),
      ),
    ),
  ),
  scoring: v.exactOptional(v.picklist(FACT_SCORING)),
});

const config = {
  effect: "write",
  contract: "patch",
  featureAccess: { featureId: LIST_VERIFICATION_FEATURE_ID, type: "required" },
  description:
    "Set evidential details of one fact item. Send at least one; a detail " +
    "left out keeps its value and null clears it. The details are when " +
    "it happened (a date with day, month or year precision; a partial date " +
    "is stored as its first day), what kind of evidence and medium carry it, " +
    "how unambiguous its meaning is (confidence; null when not stated), a note where that meaning " +
    "is contested, and whether verifications may rely on it (`held` keeps it " +
    "out until confirmed). Only `fact` items carry detail.",
  permissions: { entity: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: legalListRealtimeUpdates,
  mcp: {
    type: "capability",
    reason: "workspace_schema",
    consumesServices: false,
  },
  body: bodySchema,
} satisfies WorkspaceHandlerConfig;

const FACT_DETAIL_FIELDS = [
  "occurredOn",
  "occurredOnPrecision",
  "evidenceKind",
  "medium",
  "confidence",
  "interpretationNote",
  "scoring",
] as const satisfies readonly (keyof typeof legalListFactDetails.$inferSelect)[];

type FactDetailValues = Pick<
  typeof legalListFactDetails.$inferSelect,
  (typeof FACT_DETAIL_FIELDS)[number]
>;

/** The columns a request sets; the ones it leaves out are absent. */
const sentDetails = ({
  occurredOn,
  evidenceKind,
  medium,
  confidence,
  interpretationNote,
  scoring,
}: v.InferOutput<typeof bodySchema>): Partial<FactDetailValues> => ({
  ...(occurredOn === null && { occurredOn: null, occurredOnPrecision: null }),
  ...(occurredOn && {
    occurredOn: canonicalFactDate(occurredOn.date, occurredOn.precision),
    occurredOnPrecision: occurredOn.precision,
  }),
  ...(evidenceKind !== undefined && { evidenceKind }),
  ...(medium !== undefined && { medium }),
  ...(confidence !== undefined && { confidence }),
  ...(interpretationNote !== undefined && { interpretationNote }),
  ...(scoring !== undefined && { scoring }),
});

const updateFactDetails = createSafeHandler(
  config,
  async function* ({ safeDb, workspaceId, user, body, recordAuditEvent }) {
    const { listId, itemEntityId } = body;
    const sent = sentDetails(body);
    if (Object.keys(sent).length === 0) {
      return Result.err(
        new HandlerError({
          status: 400,
          code: "fact_detail_required",
          message: "Send at least one detail to change.",
        }),
      );
    }

    const result = yield* Result.await(
      safeDb(async (tx) => {
        const item = (
          await tx
            .select({ listItemType: entities.listItemType })
            .from(legalListItems)
            .innerJoin(
              entities,
              and(
                eq(entities.id, legalListItems.entityId),
                eq(entities.workspaceId, legalListItems.workspaceId),
              ),
            )
            .where(
              and(
                eq(legalListItems.entityId, itemEntityId),
                eq(legalListItems.listId, listId),
                eq(legalListItems.workspaceId, workspaceId),
              ),
            )
            .limit(1)
        ).at(0);
        if (item === undefined) {
          return { type: "not-found" } as const;
        }
        if (item.listItemType !== LIST_ITEM_TYPE.FACT) {
          return { type: "not-a-fact" } as const;
        }

        // A first detail has no row to lock. Inserting it waits for anyone
        // describing the same fact, so the read below sees what they stored.
        const inserted = await tx
          .insert(legalListFactDetails)
          .values({ itemEntityId, workspaceId, listId, updatedBy: user.id })
          .onConflictDoNothing({ target: legalListFactDetails.itemEntityId })
          .returning({ itemEntityId: legalListFactDetails.itemEntityId });
        const stored = (
          await tx
            .select()
            .from(legalListFactDetails)
            .where(
              and(
                eq(legalListFactDetails.itemEntityId, itemEntityId),
                eq(legalListFactDetails.workspaceId, workspaceId),
              ),
            )
            .limit(1)
            .for("update")
        ).at(0);
        if (stored === undefined) {
          return { type: "not-found" } as const;
        }

        const existing = inserted.length === 0 ? stored : undefined;
        const values: FactDetailValues = {
          occurredOn: stored.occurredOn,
          occurredOnPrecision: stored.occurredOnPrecision,
          evidenceKind: stored.evidenceKind,
          medium: stored.medium,
          confidence: stored.confidence,
          interpretationNote: stored.interpretationNote,
          scoring: stored.scoring,
          ...sent,
        };
        const changeEntries = new Map<string, { old: unknown; new: unknown }>();
        for (const key of FACT_DETAIL_FIELDS) {
          const old = existing?.[key] ?? null;
          if (old !== values[key]) {
            changeEntries.set(key, { old, new: values[key] });
          }
        }
        const changes: FieldDiffs = Object.fromEntries(changeEntries);
        if (existing !== undefined && changeEntries.size === 0) {
          return { type: "unchanged", values } as const;
        }

        await tx
          .update(legalListFactDetails)
          .set({ ...sent, updatedBy: user.id, updatedAt: new Date() })
          .where(
            and(
              eq(legalListFactDetails.itemEntityId, itemEntityId),
              eq(legalListFactDetails.workspaceId, workspaceId),
            ),
          );
        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.LEGAL_LIST_ITEM,
          resourceId: itemEntityId,
          changes,
          metadata: {
            operation: LIST_VERIFICATION_ITEM_OPERATION.factDetailsSet,
            listId,
          },
        });
        return { type: "updated", values } as const;
      }),
    );

    if (result.type === "not-found") {
      return Result.err(
        new HandlerError({ status: 404, message: "List item not found" }),
      );
    }
    if (result.type === "not-a-fact") {
      return Result.err(
        new HandlerError({
          status: 422,
          message:
            "Only fact items carry evidential detail; change the item type to `fact` first.",
        }),
      );
    }
    const projected: FactDetailsProjection = {
      itemEntityId,
      ...result.values,
    };
    return Result.ok(projected);
  },
);

type FactDetailsRow = typeof legalListFactDetails.$inferSelect;
type FactDetailsProjection = Pick<
  FactDetailsRow,
  "itemEntityId" | (typeof FACT_DETAIL_FIELDS)[number]
>;

const UNPROJECTED_FACT_DETAIL_COLUMNS = [
  "entityFeatureGate", // RLS state is internal to the gate.
  // Scope keys the caller sent in the request.
  "workspaceId",
  "listId",
  // Bookkeeping: who last saved and when is in the audit trail.
  "updatedBy",
  "createdAt",
  "updatedAt",
] as const satisfies readonly (keyof FactDetailsRow)[];

type MissingProjectedFactDetailColumn = UnprojectedColumns<
  FactDetailsRow,
  FactDetailsProjection,
  (typeof UNPROJECTED_FACT_DETAIL_COLUMNS)[number]
>;
type UnexpectedProjectedFactDetailColumn = UnbackedProjectionKeys<
  FactDetailsRow,
  FactDetailsProjection,
  (typeof UNPROJECTED_FACT_DETAIL_COLUMNS)[number]
>;

true satisfies MissingProjectedFactDetailColumn extends never ? true : never;
true satisfies UnexpectedProjectedFactDetailColumn extends never ? true : never;

export default updateFactDetails;
