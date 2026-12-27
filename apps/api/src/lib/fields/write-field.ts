import { panic, Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { API_VERSION_CONFLICT_ERROR_CODE } from "@stll/api-contract";
import type { AiCellSettlement } from "@stll/api-contract";
import { apiDateSchema } from "@stll/api-contract/api-date";
import type { PermissionInput } from "@stll/permissions";
import { Temporal } from "@stll/time";

import type { SafeDb } from "@/api/db/safe-db-types";
import {
  cellMetadata,
  entities,
  fields,
  justifications,
} from "@/api/db/schema";
import { currencyCodeSchema } from "@/api/db/schema-validators";
import type {
  CellMetadata,
  FieldContent,
  MachineCellValue,
} from "@/api/db/schema-validators";
import type { Transaction } from "@/api/db/types";
import { createErrorCapture, detached } from "@/api/lib/analytics/capture";
import { arrayOrEmpty } from "@/api/lib/array";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditAction, AuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { acquireCellLock } from "@/api/lib/cell-lock";
import { displayNameSchema, userIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { nextCellOverride } from "@/api/lib/fields/cell-override";
import { afterCommit } from "@/api/lib/idempotency/commit-effects";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { hasMemberPermission } from "@/api/lib/permission-authorization";
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";
import { flushEntitySearchRepairs } from "@/api/lib/search/projection-repair-flush";
import { enqueueEntitySearchRepairs } from "@/api/lib/search/projection-repair-queue";

/**
 * The single writer of a person's own field value (one document cell). Every
 * surface that sets a cell on a member's behalf (REST, MCP, Kanban moves,
 * chat) calls `writeFieldValue`, so the authority check, the manual-edit cell
 * lock, the lock order, the write and its audit event cannot differ between
 * them. Direct writes to the field tables elsewhere are refused by the
 * `no-direct-field-write` lint rule.
 */

/** What a member's credential must grant to set a cell. */
export const FIELD_VALUE_WRITE_PERMISSIONS = {
  entity: ["create", "update"],
} satisfies PermissionInput;

export const upsertFieldContentSchema = v.pipe(
  v.union([
    v.object({
      version: v.literal(1),
      type: v.pipe(
        v.literal("text"),
        v.description("Value type; must match the property's value type"),
      ),
      value: v.string(),
    }),
    v.object({
      version: v.literal(1),
      type: v.pipe(
        v.literal("single-select"),
        v.description("Value type; must match the property's value type"),
      ),
      value: v.nullable(v.string()),
    }),
    v.object({
      version: v.literal(1),
      type: v.pipe(
        v.literal("multi-select"),
        v.description("Value type; must match the property's value type"),
      ),
      value: v.array(v.pipe(v.string(), v.minLength(1))),
    }),
    v.object({
      version: v.literal(1),
      type: v.pipe(
        v.literal("date"),
        v.description("Value type; must match the property's value type"),
      ),
      value: v.nullable(apiDateSchema),
    }),
    v.object({
      version: v.literal(1),
      type: v.pipe(
        v.literal("int"),
        v.description("Value type; must match the property's value type"),
      ),
      value: v.pipe(v.number(), v.integer()),
      currency: v.nullable(
        currencyCodeSchema(
          "For int values only: 3-letter ISO currency code, or null",
        ),
      ),
    }),
    v.object({
      version: v.literal(1),
      type: v.pipe(
        v.literal("money"),
        v.description("Value type; must match the property's value type"),
      ),
      amountCents: v.pipe(
        v.pipe(v.number(), v.integer()),
        v.description("Amount in the currency's minor units"),
      ),
      currency: currencyCodeSchema("3-letter ISO currency code"),
    }),
    v.object({
      version: v.literal(1),
      type: v.pipe(
        v.literal("person"),
        v.description("Empty person sentinel that clears the property value"),
      ),
      userId: v.null(),
      name: v.literal(""),
      image: v.null(),
    }),
    v.object({
      version: v.literal(1),
      type: v.pipe(
        v.literal("person"),
        v.description("Value type; must match the property's value type"),
      ),
      userId: v.nullable(userIdSchema),
      name: displayNameSchema(),
      image: v.nullable(v.pipe(v.string(), v.maxLength(2048))),
    }),
    v.object({
      version: v.literal(1),
      type: v.literal("clip"),
      url: v.pipe(v.string(), v.maxLength(2048)),
      snippet: v.exactOptional(v.pipe(v.string(), v.maxLength(10_000))),
      citation: v.exactOptional(v.pipe(v.string(), v.maxLength(1000))),
      jurisdiction: v.exactOptional(v.pipe(v.string(), v.maxLength(128))),
      sourceType: v.exactOptional(v.pipe(v.string(), v.maxLength(64))),
    }),
  ]),
  v.description("The value to set; 'type' must match the property."),
);

export type FieldWriteContent = v.InferOutput<typeof upsertFieldContentSchema>;

/**
 * An edit to a multi-select cell as the options added and removed. It applies
 * to the options the cell holds when it is locked, so options someone else
 * changed meanwhile stay as they left them.
 */
export const multiSelectChangeSchema = v.strictObject({
  version: v.literal(1),
  type: v.pipe(
    v.literal("multi-select-change"),
    v.description("Adds and removes options of a multi-select property"),
  ),
  added: v.array(v.pipe(v.string(), v.minLength(1))),
  removed: v.array(v.pipe(v.string(), v.minLength(1))),
});

type MultiSelectChange = v.InferOutput<typeof multiSelectChangeSchema>;

type MarkManualEditArgs = {
  tx: Transaction;
  workspaceId: SafeId<"workspace">;
  entityVersionId: SafeId<"entityVersion">;
  propertyId: SafeId<"property">;
  userId: string;
  /** The field row this write replaces, read under the cell lock. */
  replaced: ReplacedFieldRow | undefined;
};

type ReplacedFieldRow = {
  id: SafeId<"field">;
  content: FieldContent;
  aiSettlement: AiCellSettlement | null;
  justification: MachineCellValue["justification"];
};

/**
 * Locks the cell against later runs and, when the write replaces a run's
 * outcome, keeps that outcome (value and citations) as the cell's override.
 * The caller holds the cell lock.
 */
const markCellManuallyEdited = async ({
  tx,
  workspaceId,
  entityVersionId,
  propertyId,
  userId,
  replaced,
}: MarkManualEditArgs) => {
  const existingRows = await tx
    .select({ metadata: cellMetadata.metadata })
    .from(cellMetadata)
    .where(
      and(
        eq(cellMetadata.entityVersionId, entityVersionId),
        eq(cellMetadata.propertyId, propertyId),
      ),
    )
    .limit(1);
  const existing = existingRows.at(0)?.metadata;
  const now = Temporal.Now.instant().toString({ fractionalSecondDigits: 3 });

  // Preserve an explicit lock so we don't overwrite its provenance/reason.
  const lockProvenance =
    existing?.locked === true
      ? existing.lockProvenance
      : {
          lockedBy: userId,
          lockedAt: now,
          reason: "manual-edit" as const,
        };
  const override = nextCellOverride({
    existing: existing?.override,
    replaced,
    editedBy: userId,
    editedAt: now,
  });

  const metadata: CellMetadata = {
    version: 1,
    manualFlags: arrayOrEmpty(existing?.manualFlags),
    ...(existing?.flagProvenance && {
      flagProvenance: existing.flagProvenance,
    }),
    locked: true,
    ...(lockProvenance && { lockProvenance }),
    ...(override && { override }),
  };

  // audit: skip - caller records the manual field edit that this lock supports.
  await tx
    .insert(cellMetadata)
    .values({
      workspaceId,
      entityVersionId,
      propertyId,
      metadata,
      createdBy: userId,
      updatedBy: userId,
    })
    .onConflictDoUpdate({
      target: [cellMetadata.entityVersionId, cellMetadata.propertyId],
      set: {
        metadata,
        updatedBy: userId,
        updatedAt: new Date(),
      },
    });
  return override;
};

/** The field row a write replaces, with its citations, read under the cell lock. */
const readReplacedField = async ({
  tx,
  entityVersionId,
  propertyId,
}: {
  tx: Transaction;
  entityVersionId: SafeId<"entityVersion">;
  propertyId: SafeId<"property">;
}): Promise<ReplacedFieldRow | undefined> => {
  const rows = await tx
    .select({
      id: fields.id,
      content: fields.content,
      aiSettlement: fields.aiSettlement,
      justificationContent: justifications.content,
      boundingBoxes: justifications.boundingBoxes,
      fileFieldIds: justifications.fileFieldIds,
    })
    .from(fields)
    .leftJoin(
      justifications,
      and(
        eq(justifications.fieldId, fields.id),
        eq(justifications.workspaceId, fields.workspaceId),
      ),
    )
    .where(
      and(
        eq(fields.propertyId, propertyId),
        eq(fields.entityVersionId, entityVersionId),
      ),
    )
    .limit(1);
  const row = rows.at(0);
  if (row === undefined) {
    return undefined;
  }
  return {
    id: row.id,
    content: row.content,
    aiSettlement: row.aiSettlement,
    justification:
      row.justificationContent === null
        ? null
        : {
            content: row.justificationContent,
            boundingBoxes: row.boundingBoxes,
            fileFieldIds: arrayOrEmpty(row.fileFieldIds),
          },
  };
};

// What counts as an empty cell is per content type. A clip cannot reach here
// (property content types never include clip), and the variants that carry no
// `value` answer for themselves: a money amount of zero is an amount, and a
// person is empty only when unnamed.
const isEmptyContent = (content: FieldWriteContent): boolean => {
  switch (content.type) {
    case "text":
    case "single-select":
    case "date":
      return content.value === null || content.value === "";
    case "multi-select":
      return content.value.length === 0;
    case "person":
      return content.name === "";
    case "int":
    case "money":
    case "clip":
      return false;
    default:
      content satisfies never;
      return panic("Unhandled field content type");
  }
};

/** The value a write stores in the cell it locked; `null` clears the cell. */
const resolveStoredContent = (
  content: FieldWriteContent | MultiSelectChange | null,
  current: FieldContent | undefined,
): FieldWriteContent | null => {
  if (content === null) {
    return null;
  }
  if (content.type !== "multi-select-change") {
    return isEmptyContent(content) ? null : content;
  }
  const options = new Set(
    current?.type === "multi-select" ? current.value : [],
  );
  for (const option of content.removed) {
    options.delete(option);
  }
  for (const option of content.added) {
    options.add(option);
  }
  return options.size === 0
    ? null
    : { version: 1, type: "multi-select", value: [...options] };
};

/** The property type a write needs, when it names one. */
const requiredPropertyType = (
  content: FieldWriteContent | MultiSelectChange | null,
): FieldWriteContent["type"] | undefined =>
  content?.type === "multi-select-change" ? "multi-select" : content?.type;

const isCalendarDate = (value: string): boolean => {
  const parsed = Result.try(() => Temporal.PlainDate.from(value));
  return Result.isOk(parsed) && parsed.value.toString() === value;
};

export type WriteFieldValueProps = {
  safeDb: SafeDb;
  /** The caller's effective authority (role plus credential attenuation). */
  authority: AuthorizedMemberRole;
  workspaceId: SafeId<"workspace">;
  userId: SafeId<"user">;
  recordAuditEvent: AuditRecorder;
  entityId: SafeId<"entity">;
  propertyId: SafeId<"property">;
  /**
   * The value to store. An empty value, or `null`, clears the cell; `null`
   * clears a cell whose type has no empty value (an `int`). A multi-select
   * change stores the cell's current options with the change applied.
   */
  content: FieldWriteContent | MultiSelectChange | null;
  /**
   * The value type the caller named, when it named one. A `null` clear that
   * names a type must still match the property, so a request about an int
   * cannot clear a text cell.
   */
  expectedType?: FieldWriteContent["type"] | undefined;
  /**
   * The field row the caller read the value from. When the cell holds another
   * row by the time it is locked, someone wrote it meanwhile, and the write is
   * refused rather than replacing what the caller never saw.
   */
  // A replaced field no longer exists. This is a comparison token, never a lookup.
  expectedFieldId?: string | undefined;
  flushSearchRepairs?: boolean;
};

const scheduleEntitySearchRepairFlush = (entityId: SafeId<"entity">): void => {
  afterCommit(() => {
    // recovered-by: search.repairProjections
    detached(
      async () =>
        flushEntitySearchRepairs([entityId]).catch(
          createErrorCapture(
            handlerErrorContext("writeFieldValue.flushEntitySearchRepairs"),
          ),
        ),
      "write-field.flush-entity-search-repairs",
    );
  });
};

/** The caller already holds both the entity row and the cell lock. */
const storeLockedValue = async (
  tx: Transaction,
  {
    workspaceId,
    propertyId,
    entityVersionId,
    storedContent,
  }: {
    workspaceId: SafeId<"workspace">;
    propertyId: SafeId<"property">;
    entityVersionId: SafeId<"entityVersion">;
    storedContent: FieldWriteContent | null;
  },
) => {
  // audit: skip - writeFieldValue records both old and new content in this transaction.
  await tx
    .delete(fields)
    .where(
      and(
        eq(fields.propertyId, propertyId),
        eq(fields.entityVersionId, entityVersionId),
      ),
    );

  let fieldId: SafeId<"field"> | null = null;
  if (storedContent !== null) {
    fieldId = createSafeId<"field">();
    // audit: skip - writeFieldValue records both old and new content in this transaction.
    await tx.insert(fields).values({
      id: fieldId,
      workspaceId,
      propertyId,
      entityVersionId,
      content: storedContent,
    });
  }

  return fieldId;
};

/**
 * Sets one cell for a member: checks the member's authority, takes the entity
 * row lock and then the cell lock (the order `update-cell-metadata.ts` uses),
 * marks the cell as manually edited, replaces the value and records the FIELD
 * audit event, all in one transaction.
 *
 * @yields A failed database read or write, ending the write.
 */
export const writeFieldValue = async function* ({
  safeDb,
  authority,
  workspaceId,
  userId,
  recordAuditEvent,
  entityId,
  propertyId,
  content,
  expectedType,
  expectedFieldId,
  flushSearchRepairs = true,
}: WriteFieldValueProps) {
  const requestedType = requiredPropertyType(content) ?? expectedType;
  if (!hasMemberPermission(authority, FIELD_VALUE_WRITE_PERMISSIONS)) {
    return Result.err(new HandlerError({ status: 403, message: "Forbidden" }));
  }

  const writeResult = yield* Result.await(
    safeDb(async (tx) => {
      const property = await tx.query.properties.findFirst({
        columns: { id: true, content: true },
        where: {
          id: { eq: propertyId },
          workspaceId: { eq: workspaceId },
        },
      });

      if (!property) {
        return { status: "property-not-found" as const };
      }

      if (
        requestedType !== undefined &&
        property.content.type !== requestedType
      ) {
        return { status: "property-type-mismatch" as const };
      }

      if (
        content?.type === "date" &&
        content.value !== null &&
        !isCalendarDate(content.value)
      ) {
        return { status: "invalid-calendar-date" as const };
      }

      // Lock acquisition order (entity row → advisory cell lock)
      // must match update-cell-metadata.ts. Reversing here would
      // deadlock against a concurrent manual-flag update on the
      // same cell.
      const entityRows = await tx
        .select({
          id: entities.id,
          currentVersionId: entities.currentVersionId,
          kind: entities.kind,
          readOnly: entities.readOnly,
        })
        .from(entities)
        .where(
          and(eq(entities.id, entityId), eq(entities.workspaceId, workspaceId)),
        )
        .for("update");
      const entity = entityRows.at(0);

      if (!entity) {
        return { status: "entity-not-found" as const };
      }
      if (entity.readOnly) {
        return { status: "entity-read-only" as const };
      }
      if (!entity.currentVersionId) {
        return { status: "entity-without-version" as const };
      }

      const entityVersionId = entity.currentVersionId;

      await acquireCellLock({
        tx,
        entityVersionId,
        propertyId: property.id,
      });
      const existingField = await readReplacedField({
        tx,
        entityVersionId,
        propertyId: property.id,
      });
      if (
        expectedFieldId !== undefined &&
        (existingField?.id ?? "empty") !== expectedFieldId
      ) {
        return { status: "cell-changed" as const };
      }
      const storedContent = resolveStoredContent(
        content,
        existingField?.content,
      );
      const override = await markCellManuallyEdited({
        tx,
        workspaceId,
        entityVersionId,
        propertyId: property.id,
        userId,
        replaced: existingField,
      });

      const fieldId = await storeLockedValue(tx, {
        workspaceId,
        propertyId: property.id,
        entityVersionId,
        storedContent,
      });
      await tx
        .update(entities)
        .set({ updatedAt: new Date() })
        .where(eq(entities.id, entityId));

      let action: AuditAction = AUDIT_ACTION.CREATE;
      if (storedContent === null) {
        action = AUDIT_ACTION.DELETE;
      } else if (existingField) {
        action = AUDIT_ACTION.UPDATE;
      }

      await recordAuditEvent(tx, {
        action,
        resourceType: AUDIT_RESOURCE_TYPE.FIELD,
        resourceId: `${entityVersionId}:${property.id}`,
        changes: {
          content: {
            old: existingField?.content ?? null,
            new: storedContent,
          },
        },
        metadata: {
          entityId,
          kind: entity.kind,
          propertyId: property.id,
          entityVersionId,
          // Names the run whose value this edit replaces, so the audit trail
          // reads "value from run R, replaced by U" without a join.
          ...(override !== undefined && {
            overridesMachineRunId: override.machine.settlement.runId,
          }),
        },
        // The cell's own matter, whichever matter the recorder is bound to
        // (a chat turn may write into any matter it is authorized for).
        workspaceId,
      });

      await enqueueEntitySearchRepairs(tx, [entityId]);

      return { status: "ok" as const, fieldId };
    }),
  );

  switch (writeResult.status) {
    case "ok":
      break;
    case "property-not-found":
      return Result.err(
        new HandlerError({
          status: 404,
          message: "Property not found in workspace",
        }),
      );
    case "property-type-mismatch":
      return Result.err(
        new HandlerError({
          status: 400,
          message: "Property content type mismatch",
        }),
      );
    case "invalid-calendar-date":
      return Result.err(
        new HandlerError({ status: 400, message: "Invalid calendar date" }),
      );
    case "entity-not-found":
      return Result.err(
        new HandlerError({
          status: 404,
          message: "Entity not found in workspace",
        }),
      );
    case "entity-without-version":
      return Result.err(
        new HandlerError({
          status: 404,
          message: "Entity has no current version",
        }),
      );
    case "cell-changed":
      return Result.err(
        new HandlerError({
          status: 409,
          code: API_VERSION_CONFLICT_ERROR_CODE,
          message: "The cell changed after it was read",
        }),
      );
    case "entity-read-only":
      return Result.err(
        new HandlerError({ status: 409, message: "Entity is read-only" }),
      );
    default:
      writeResult satisfies never;
      return panic(`Unhandled write-field status: ${String(writeResult)}`);
  }

  if (flushSearchRepairs) {
    scheduleEntitySearchRepairFlush(entityId);
  }
  // Deltas compose against the locked set. Replacements return the exact
  // revision the next edit in a local queue may build on.
  return Result.ok({
    ...(content?.type !== "multi-select-change" && {
      fieldId: writeResult.fieldId,
    }),
  });
};
