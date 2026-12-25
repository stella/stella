import { and, eq } from "drizzle-orm";

import { LEGAL_LIST_ITEM_OPERATION } from "@stll/api-contract/audit-log";
import type { LegalListItemOperation } from "@stll/api-contract/audit-log";
import type { ListItemType } from "@stll/api-contract/entity-options";

import { legalListFactDetails } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import {
  lockListItemDetails,
  shareListItemType,
} from "@/api/lib/db/aggregate-lock";
import {
  DATED_LIST_ITEM_TYPES,
  occurredOnColumns,
} from "@/api/lib/lists/fact-details";

export const FACT_DETAIL_FIELDS = [
  "occurredOn",
  "occurredOnPrecision",
  "evidenceKind",
  "medium",
  "confidence",
  "interpretationNote",
  "scoring",
] as const satisfies readonly (keyof typeof legalListFactDetails.$inferSelect)[];
type FactDetailField = (typeof FACT_DETAIL_FIELDS)[number];

export type FactDetailValues = Pick<
  typeof legalListFactDetails.$inferSelect,
  FactDetailField
>;

const UNDESCRIBED: FactDetailValues = {
  occurredOn: null,
  occurredOnPrecision: null,
  evidenceKind: null,
  medium: null,
  confidence: null,
  interpretationNote: null,
  scoring: "included",
};

const DATE_FIELDS = [
  "occurredOn",
  "occurredOnPrecision",
] as const satisfies readonly FactDetailField[];

type WriteItemDetailsResult =
  | { type: "not-found" }
  | { type: "wrong-item-type" }
  | { type: "unchanged"; values: FactDetailValues }
  | { type: "updated"; values: FactDetailValues };

type WriteItemDetailsArgs<TField extends FactDetailField> = {
  tx: Transaction;
  workspaceId: SafeId<"workspace">;
  listId: SafeId<"legalList">;
  itemEntityId: SafeId<"entity">;
  userId: SafeId<"user">;
  recordAuditEvent: AuditRecorder;
  /** The item types that may carry these fields. */
  itemTypes: readonly ListItemType[];
  /** The fields this write owns: the ones it may send, and audits. */
  fields: readonly TField[];
  /** A field left out keeps its stored value. */
  sent: Partial<Pick<FactDetailValues, TField>>;
  operation: LegalListItemOperation;
};

/** The one write of an item's detail row, with its audit entry. */
export const writeItemDetails = async <TField extends FactDetailField>({
  tx,
  workspaceId,
  listId,
  itemEntityId,
  userId,
  recordAuditEvent,
  itemTypes,
  fields,
  sent,
  operation,
}: WriteItemDetailsArgs<TField>): Promise<WriteItemDetailsResult> => {
  const item = await shareListItemType(tx, {
    itemEntityId,
    listId,
    workspaceId,
  });
  if (item === undefined) {
    return { type: "not-found" };
  }
  if (!itemTypes.some((itemType) => itemType === item.listItemType)) {
    return { type: "wrong-item-type" };
  }

  const ownRow = and(
    eq(legalListFactDetails.itemEntityId, itemEntityId),
    eq(legalListFactDetails.workspaceId, workspaceId),
  );
  if (Object.values(sent).every((value) => value === null)) {
    const described = await tx
      .select({ itemEntityId: legalListFactDetails.itemEntityId })
      .from(legalListFactDetails)
      .where(ownRow)
      .limit(1);
    if (described.length === 0) {
      return { type: "unchanged", values: UNDESCRIBED };
    }
  }

  // A first detail has no row to lock. Inserting it waits for anyone
  // describing the same item, so the read below sees what they stored.
  const inserted = await tx
    .insert(legalListFactDetails)
    .values({ itemEntityId, workspaceId, listId, updatedBy: userId })
    .onConflictDoNothing({ target: legalListFactDetails.itemEntityId })
    .returning({ itemEntityId: legalListFactDetails.itemEntityId });
  const stored = await lockListItemDetails(tx, { itemEntityId, workspaceId });
  if (stored === undefined) {
    return { type: "not-found" };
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
  const changes = new Map<string, { old: unknown; new: unknown }>();
  for (const key of fields) {
    const old = existing?.[key] ?? null;
    if (old !== values[key]) {
      changes.set(key, { old, new: values[key] });
    }
  }
  if (existing !== undefined && changes.size === 0) {
    return { type: "unchanged", values };
  }

  await tx
    .update(legalListFactDetails)
    .set({ ...sent, updatedBy: userId, updatedAt: new Date() })
    .where(ownRow);
  await recordAuditEvent(tx, {
    action: AUDIT_ACTION.UPDATE,
    resourceType: AUDIT_RESOURCE_TYPE.LEGAL_LIST_ITEM,
    resourceId: itemEntityId,
    changes: Object.fromEntries(changes),
    metadata: { operation, listId },
  });
  return { type: "updated", values };
};

type WriteItemDateArgs = Pick<
  WriteItemDetailsArgs<FactDetailField>,
  | "tx"
  | "workspaceId"
  | "listId"
  | "itemEntityId"
  | "userId"
  | "recordAuditEvent"
> & {
  occurredOn: Parameters<typeof occurredOnColumns>[0];
};

/** Set or clear when a fact or an event happened. */
export const writeItemDate = async ({
  occurredOn,
  ...target
}: WriteItemDateArgs) =>
  await writeItemDetails({
    ...target,
    itemTypes: DATED_LIST_ITEM_TYPES,
    fields: DATE_FIELDS,
    sent: occurredOnColumns(occurredOn),
    operation: LEGAL_LIST_ITEM_OPERATION.occurredOnSet,
  });
