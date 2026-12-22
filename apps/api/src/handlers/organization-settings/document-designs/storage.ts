import { panic, Result } from "better-result";
import { and, eq, isNotNull, isNull } from "drizzle-orm";
import * as v from "valibot";

import {
  type SavedDesign,
  savedDesignSchema,
} from "@stll/api-contract/document-design";
import { classifyFailure } from "@stll/errors";

import {
  organizationLetterheads,
  organizationSettings,
  styleSets,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  type AuditRecorder,
} from "@/api/lib/audit-log";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import {
  lockStyleSetForEdit,
  withAggregateRowQuery,
} from "@/api/lib/db/aggregate-lock";
import { readBounded } from "@/api/lib/db/read-bounded";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

const MAX_ENTRIES = 50;
const designList = v.pipe(
  v.array(savedDesignSchema),
  v.maxLength(MAX_ENTRIES),
  v.check((rows) => rows.filter((row) => row.isDefault).length <= 1),
);
const columns = {
  savedDesigns: organizationSettings.savedDesigns,
  configured: isNotNull(organizationSettings.letterheadDocx).mapWith(Boolean),
};
const namedLetters = async (
  tx: Transaction,
  organizationId: SafeId<"organization">,
) =>
  await readBounded(
    tx
      .select({
        id: organizationLetterheads.id,
        name: organizationLetterheads.name,
      })
      .from(organizationLetterheads)
      .where(eq(organizationLetterheads.organizationId, organizationId))
      .orderBy(organizationLetterheads.name),
    MAX_ENTRIES,
  );

const parseDesigns = (rows: unknown) => {
  const parsed = v.safeParse(designList, rows);
  if (!parsed.success) {
    return Result.err(
      classifyFailure(
        new HandlerError({
          status: 500,
          message: "Could not read the saved designs.",
        }),
        "response_invalid",
      ),
    );
  }
  return Result.ok(parsed.output);
};
export const readDesigns = async (
  tx: Transaction,
  organizationId: SafeId<"organization">,
) => {
  const [row] = await tx
    .select(columns)
    .from(organizationSettings)
    .where(eq(organizationSettings.organizationId, organizationId))
    .limit(1);
  const designs = parseDesigns(row ? row.savedDesigns : []);
  if (Result.isError(designs)) {
    return Result.err(designs.error);
  }
  const letterheads = await namedLetters(tx, organizationId);
  if (letterheads.type === "overflow") {
    return Result.err(full());
  }
  return Result.ok({
    configured: row?.configured ?? false,
    designs: designs.value,
    letterheads: letterheads.rows,
  });
};

type ChangeDesigns = {
  tx: Transaction;
  organizationId: SafeId<"organization">;
  recordAuditEvent: AuditRecorder;
  change:
    | ({ type: "save" } & Omit<SavedDesign, "id">)
    | { type: "upload"; name: string; docx: Uint8Array }
    | { type: "remove"; item: { type: "design" | "letterhead"; id: string } };
};

const missing = () =>
  new HandlerError({
    status: 422,
    code: "not_found",
    message: "The selected design, style or letterhead is no longer available.",
  });
const duplicate = () =>
  new HandlerError({
    status: 409,
    code: "conflict",
    message: "That name is already in use.",
  });
const full = () =>
  new HandlerError({
    status: 422,
    code: "invalid_config",
    message: "Remove an unused entry before adding another.",
  });

export const changeDesigns = async ({
  tx,
  organizationId,
  recordAuditEvent,
  change,
}: ChangeDesigns) => {
  const [created] = await tx
    .insert(organizationSettings)
    .values({ id: createSafeId<"organizationSettings">(), organizationId })
    .onConflictDoNothing({ target: organizationSettings.organizationId })
    .returning({ organizationId: organizationSettings.organizationId });
  if (created) {
    await recordAuditEvent(tx, {
      action: AUDIT_ACTION.CREATE,
      resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
      resourceId: organizationId,
    });
  }
  const lock = await withAggregateRowQuery({
    aggregate: "organizationSettings",
    id: organizationId,
    tx,
    mode: "update",
    select: (lockTx) =>
      lockTx
        .select({
          organizationId: organizationSettings.organizationId,
          ...columns,
        })
        .from(organizationSettings),
  });
  const settings = lock.rows.at(0);
  if (!settings) {
    return Result.err(missing());
  }
  const parsed = parseDesigns(settings.savedDesigns);
  if (Result.isError(parsed)) {
    return Result.err(parsed.error);
  }
  const designs = parsed.value;
  const id = change.type === "remove" ? change.item.id : Bun.randomUUIDv7();
  let next: SavedDesign[] | undefined;
  switch (change.type) {
    case "save": {
      if (designs.length >= MAX_ENTRIES) {
        return Result.err(full());
      }
      if (
        designs.some(
          (row) => row.name.toLowerCase() === change.name.toLowerCase(),
        )
      ) {
        return Result.err(duplicate());
      }
      const { styleSetId, stationery } = change.options;
      if (stationery.type === "organization" && !settings.configured) {
        return Result.err(missing());
      }
      if (stationery.type === "named") {
        const [letterhead] = await tx
          .select({ id: organizationLetterheads.id })
          .from(organizationLetterheads)
          .where(
            and(
              eq(organizationLetterheads.organizationId, organizationId),
              eq(organizationLetterheads.id, stationery.id),
            ),
          )
          .limit(1);
        if (!letterhead) {
          return Result.err(missing());
        }
      }
      if (styleSetId !== null) {
        const parsedId = v.safeParse(resourceIdSchema("styleSet"), styleSetId);
        if (!parsedId.success) {
          return Result.err(missing());
        }
        await lockStyleSetForEdit(tx, parsedId.output);
        const [style] = await tx
          .select({ id: styleSets.id })
          .from(styleSets)
          .where(
            and(
              eq(styleSets.id, parsedId.output),
              eq(styleSets.organizationId, organizationId),
              isNull(styleSets.deletedAt),
            ),
          )
          .limit(1);
        if (!style) {
          return Result.err(missing());
        }
      }
      next = change.isDefault
        ? designs.map((row) => ({ ...row, isDefault: false }))
        : designs;
      next.push({
        id,
        name: change.name,
        options: change.options,
        isDefault: change.isDefault,
      });
      break;
    }
    case "upload": {
      const letters = await namedLetters(tx, organizationId);
      if (letters.type === "overflow" || letters.rows.length >= MAX_ENTRIES) {
        return Result.err(full());
      }
      const [inserted] = await tx
        .insert(organizationLetterheads)
        .values({
          organizationId,
          id,
          name: change.name,
          docx: Buffer.from(change.docx),
        })
        .onConflictDoNothing()
        .returning({ id: organizationLetterheads.id });
      if (!inserted) {
        return Result.err(duplicate());
      }
      break;
    }
    case "remove": {
      if (change.item.type === "design") {
        next = designs.filter((row) => row.id !== id);
        if (next.length === designs.length) {
          return Result.err(missing());
        }
      } else {
        if (
          designs.some(
            ({ options: { stationery } }) =>
              stationery.type === "named" && stationery.id === id,
          )
        ) {
          return Result.err(
            new HandlerError({
              status: 409,
              code: "conflict",
              message: "A saved design still uses this letterhead.",
            }),
          );
        }
        const [removed] = await tx
          .delete(organizationLetterheads)
          .where(
            and(
              eq(organizationLetterheads.organizationId, organizationId),
              eq(organizationLetterheads.id, id),
            ),
          )
          .returning({ id: organizationLetterheads.id });
        if (!removed) {
          return Result.err(missing());
        }
      }
      break;
    }
    default:
      change satisfies never;
      return panic("Unhandled document design change");
  }
  if (next) {
    await tx
      .update(organizationSettings)
      .set({ savedDesigns: next, updatedAt: new Date() })
      .where(eq(organizationSettings.organizationId, organizationId));
  }
  await recordAuditEvent(tx, {
    action: AUDIT_ACTION.UPDATE,
    resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
    resourceId: organizationId,
    metadata: {
      field: next ? "documentDesign" : "namedLetterhead",
      change: change.type,
      id,
    },
  });
  return Result.ok({ id });
};
