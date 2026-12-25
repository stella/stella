import { Result } from "better-result";
import * as v from "valibot";

import { LIST_ITEM_TYPE } from "@stll/api-contract/entity-options";

import type { legalListFactDetails } from "@/api/db/schema";
import { legalListRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIST_VERIFICATION_FEATURE_ID } from "@/api/lib/feature-access/registry";
import {
  FACT_CONFIDENCES,
  FACT_DETAIL_LIMITS,
  FACT_SCORING,
  occurredOnColumns,
  occurredOnSchema,
} from "@/api/lib/lists/fact-details";
import { LIST_VERIFICATION_ITEM_OPERATION } from "@/api/lib/lists/item-operations";
import {
  FACT_DETAIL_FIELDS,
  writeItemDetails,
} from "@/api/lib/lists/write-item-details";
import type { FactDetailValues } from "@/api/lib/lists/write-item-details";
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
  occurredOn: v.exactOptional(v.nullable(occurredOnSchema)),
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
    "out until confirmed). Only `fact` items carry detail; the date of an " +
    "`event` is set with lists.items.update.",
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

/** The columns a request sets; the ones it leaves out are absent. */
const sentDetails = ({
  occurredOn,
  evidenceKind,
  medium,
  confidence,
  interpretationNote,
  scoring,
}: v.InferOutput<typeof bodySchema>): Partial<FactDetailValues> => ({
  ...(occurredOn !== undefined && occurredOnColumns(occurredOn)),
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
      safeDb(
        async (tx) =>
          await writeItemDetails({
            tx,
            workspaceId,
            listId,
            itemEntityId,
            userId: user.id,
            recordAuditEvent,
            itemTypes: [LIST_ITEM_TYPE.FACT],
            fields: FACT_DETAIL_FIELDS,
            sent,
            operation: LIST_VERIFICATION_ITEM_OPERATION.factDetailsSet,
          }),
      ),
    );

    if (result.type === "not-found") {
      return Result.err(
        new HandlerError({ status: 404, message: "List item not found" }),
      );
    }
    if (result.type === "wrong-item-type") {
      return Result.err(
        new HandlerError({
          status: 422,
          message:
            "Only fact items carry evidential detail; change the item type to `fact` first, or set an event's date with lists.items.update.",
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
