import { Result } from "better-result";
import { and, asc, eq, gt, inArray, or, sql } from "drizzle-orm";
import * as v from "valibot";

import { entities, fields, properties } from "@/api/db/schema";
import { fieldRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ORG_AI_CONFIG_STATUS } from "@/api/lib/ai-config-loader-core";
import { storedAIConfigUnreadableError } from "@/api/lib/ai-config-response";
import {
  ACCOUNT_ACCESS,
  configuredModelAdmission,
  createSafeHandler,
} from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import type { BilingualAIContext } from "@/api/lib/bilingual/ai";
import type { SafeId } from "@/api/lib/branded-types";
import {
  paginationCursorSchema,
  resourceIdSchema,
} from "@/api/lib/custom-schema";
import { translateTaggedSegments } from "@/api/lib/document-translation/ai";
import type { TaggedTranslationSegment } from "@/api/lib/document-translation/ai";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  FIELD_VALUE_WRITE_PERMISSIONS,
  writeFieldValue,
} from "@/api/lib/fields/write-field";
import {
  createRequestBudget,
  RequestOutOfTimeError,
} from "@/api/lib/load/request-budget";
import { requestTimeoutFor } from "@/api/lib/load/request-time-limits";
import {
  decodePaginationCursor,
  encodePaginationCursor,
} from "@/api/lib/pagination";

import {
  cellTaggedText,
  keepsBracketMarks,
  unwrapCellTranslation,
} from "./translate-marks";

const IDS_MAX = 500;
/** Answers one request translates: one model call, plus one retry call. */
const BATCH_SIZE = 40;
/**
 * For the model calls of one request. With the batch's writes after them the
 * response stays inside the 60 s after which the edge gives up on it.
 */
const TIMEOUT_MS = 45_000;

const cursorPartsSchema = v.tuple([
  resourceIdSchema("entity"),
  resourceIdSchema("property"),
]);

const config = {
  effect: "write",
  contract: "patch",
  actionAdmission: { type: "handler", actionKind: "cells.translate" },
  contentDelivery: {
    type: "none",
    reason: "Returns translation counts rather than stored-file bytes.",
  },
  description:
    "Translate the text answers of a matter's AI columns into another " +
    "language, without re-running the extraction. Narrow it to rows with " +
    "entityIds and to columns with propertyIds. One call translates a " +
    "bounded batch of answers: while nextCursor is not null, call again " +
    "with it as cursor and the same other inputs. Each translated cell " +
    "keeps the original answer and its citations as a restorable override. " +
    "Consumes AI usage.",
  permissions: FIELD_VALUE_WRITE_PERMISSIONS,
  accountAccess: ACCOUNT_ACCESS.sandbox,
  requestTimeoutMs: requestTimeoutFor(TIMEOUT_MS),
  access: "write",
  realtime: fieldRealtimeUpdates,
  mcp: {
    type: "capability",
    reason: "workflow_orchestration",
    consumesServices: true,
  },
  body: v.object({
    targetLang: v.pipe(
      v.string(),
      v.regex(/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/u),
      v.maxLength(16),
    ),
    entityIds: v.optional(
      v.pipe(v.array(resourceIdSchema("entity")), v.maxLength(IDS_MAX)),
    ),
    propertyIds: v.optional(
      v.pipe(v.array(resourceIdSchema("property")), v.maxLength(IDS_MAX)),
    ),
    cursor: v.optional(paginationCursorSchema()),
  }),
  requiresUsage: { actionType: "chat", modelTask: "chat" },
  aggregateMutation: {
    type: "independent",
    reason:
      "Writes each cell in its own writeFieldValue transaction, which takes the entity row and cell locks; no invariant spans cells.",
  },
} satisfies WorkspaceHandlerConfig;

type CellPosition = {
  entityId: SafeId<"entity">;
  propertyId: SafeId<"property">;
};

/** Where the next call goes on: behind this cell, in the order of the read. */
const cursorAfter = ({ entityId, propertyId }: CellPosition) =>
  encodePaginationCursor([entityId, propertyId]);

type TranslatableCell = { fieldId: string; text: string };

/**
 * The accepted translations of a batch, by field id. The translator is told to
 * translate only between marker pairs, so each answer travels inside one and
 * is accepted only when the pair comes back with the answer's bracket marks.
 * Answers that came back missing or changed get one more call.
 */
const translateCells = async (
  cells: readonly TranslatableCell[],
  translate: (
    segments: TaggedTranslationSegment[],
  ) => Promise<Map<string, string>>,
) => {
  const sourceById = new Map(cells.map((cell) => [cell.fieldId, cell.text]));
  const accepted = new Map<string, string>();
  const attempt = async (pending: readonly TranslatableCell[]) => {
    const translated = await translate(
      pending.map((cell) => ({
        id: cell.fieldId,
        taggedText: cellTaggedText(cell.text),
      })),
    );
    for (const [id, taggedText] of translated) {
      const source = sourceById.get(id);
      const text = unwrapCellTranslation(taggedText);
      if (
        source !== undefined &&
        text !== null &&
        keepsBracketMarks(source, text)
      ) {
        accepted.set(id, text);
      }
    }
  };
  await attempt(cells);
  const retry = cells.filter((cell) => !accepted.has(cell.fieldId));
  if (retry.length > 0) {
    await attempt(retry);
  }
  return accepted;
};

type SettleCellsOptions<TCell> = {
  cells: readonly TCell[];
  /** The accepted translations, by field id. */
  translated: ReadonlyMap<string, string>;
  write: (cell: TCell, value: string) => Promise<Result<unknown, unknown>>;
};

/**
 * Writes the translations in the order of the cells, until the request is out
 * of time. A cell that cannot be written counts as failed; the cells written
 * before it stay written and are reported.
 */
const settleCells = async <TCell extends TranslatableCell & CellPosition>({
  cells,
  translated,
  write,
}: SettleCellsOptions<TCell>) => {
  let written = 0;
  let unchanged = 0;
  let failed = 0;
  let last: TCell | null = null;
  const changedEntityIds = new Set<SafeId<"entity">>();
  const settled = (stoppedAfter: TCell | null) => ({
    translated: written,
    unchanged,
    failed,
    changedEntityIds: [...changedEntityIds],
    stoppedAfter,
  });
  for (const cell of cells) {
    const text = translated.get(cell.fieldId);
    if (text === undefined) {
      failed += 1;
    } else if (text === cell.text) {
      unchanged += 1;
    } else {
      // await-in-loop: the cells are written in order, so a stop leaves one
      // position to go on from.
      const result = await write(cell, text);
      if (Result.isOk(result)) {
        written += 1;
        changedEntityIds.add(cell.entityId);
      } else if (!(result.error instanceof RequestOutOfTimeError)) {
        failed += 1;
      } else if (written === 0) {
        return Result.err(result.error);
      } else {
        return Result.ok(settled(last));
      }
    }
    last = cell;
  }
  return Result.ok(settled(null));
};

const cellsTranslate = createSafeHandler(
  config,
  async function* ({
    body,
    memberRole,
    modelAdmission,
    recordAuditEvent,
    request,
    safeDb,
    session,
    user,
    workspaceId,
    getOrgAISettings,
  }) {
    const budget = createRequestBudget({
      workMs: TIMEOUT_MS,
      signal: request.signal,
    });
    const {
      managedAIResidency,
      orgAIConfig,
      orgAIConfigStatus,
      promptCachingEnabled,
    } = await getOrgAISettings();
    if (orgAIConfigStatus === ORG_AI_CONFIG_STATUS.unreadable) {
      return Result.err(storedAIConfigUnreadableError());
    }

    const after =
      body.cursor === undefined
        ? undefined
        : v.safeParse(cursorPartsSchema, decodePaginationCursor(body.cursor));
    if (after !== undefined && !after.success) {
      return Result.err(
        new HandlerError({
          status: 400,
          code: "invalid_cursor",
          message:
            "Invalid cursor; call matters.cells.translate without cursor to restart",
        }),
      );
    }

    // Cells in a stable order of their identity: a written cell gets a new
    // field row, so the row id cannot carry the position between calls. The
    // walk reads the table as it is at each call, not a snapshot: an answer
    // that appears behind the cursor waits for the next translation.
    const rows = yield* Result.await(
      safeDb((tx) =>
        tx
          .select({
            fieldId: fields.id,
            entityId: entities.id,
            propertyId: fields.propertyId,
            content: fields.content,
            toolType: sql<string | null>`${properties.tool}->>'type'`,
          })
          .from(fields)
          .innerJoin(
            entities,
            and(
              eq(entities.currentVersionId, fields.entityVersionId),
              eq(entities.workspaceId, workspaceId),
              eq(entities.readOnly, false),
            ),
          )
          .innerJoin(
            properties,
            and(
              eq(properties.id, fields.propertyId),
              eq(properties.workspaceId, workspaceId),
            ),
          )
          .where(
            and(
              eq(fields.workspaceId, workspaceId),
              sql`${fields.content}->>'type' = 'text'`,
              sql`${properties.tool}->>'type' = 'ai-model'`,
              body.entityIds && inArray(entities.id, body.entityIds),
              body.propertyIds && inArray(fields.propertyId, body.propertyIds),
              after &&
                or(
                  gt(entities.id, after.output[0]),
                  and(
                    eq(entities.id, after.output[0]),
                    gt(fields.propertyId, after.output[1]),
                  ),
                ),
            ),
          )
          .orderBy(asc(entities.id), asc(fields.propertyId))
          .limit(BATCH_SIZE + 1),
      ),
    );
    const batch = rows.slice(0, BATCH_SIZE);
    const last = batch.at(-1);
    const nextCursor =
      rows.length > BATCH_SIZE && last !== undefined ? cursorAfter(last) : null;

    const cells = batch.flatMap((row) =>
      row.toolType === "ai-model" &&
      row.content.type === "text" &&
      row.content.value.trim() !== ""
        ? [{ ...row, text: row.content.value }]
        : [],
    );
    if (cells.length === 0) {
      return Result.ok({
        translated: 0,
        unchanged: 0,
        failed: 0,
        changedEntityIds: [],
        nextCursor,
      });
    }

    const organizationId = session.activeOrganizationId;
    const context: BilingualAIContext = {
      admission: configuredModelAdmission({ modelAdmission }),
      organizationId,
      workspaceId,
      orgAIConfig,
      managedAIResidency,
      promptCachingEnabled,
      abortSignal: budget.signal,
      scopeKey: workspaceId,
      usageMetering: {
        actionType: "chat",
        organizationId,
        safeDb,
        serviceTier: "standard",
        userId: user.id,
        workspaceId,
      },
    };
    const languages = {
      type: "automatic-source",
      targetLang: body.targetLang,
    } as const;
    const translate = async (segments: TaggedTranslationSegment[]) =>
      await translateTaggedSegments({
        segments,
        preceding: [],
        languages,
        context,
      });

    const translated = yield* (
      await Result.tryPromise({
        try: async () => await translateCells(cells, translate),
        catch: (cause) =>
          new HandlerError({
            status: 502,
            code: "upstream_unavailable",
            message: "Could not translate the answers. Please try again.",
            cause,
          }),
      })
    ).mapError(budget.explain);

    const settled = await settleCells({
      cells,
      translated,
      // Each answer is its own writeFieldValue transaction (entity and cell
      // locks, override, audit); a request holds at most BATCH_SIZE of them.
      write: async ({ entityId, propertyId, fieldId }, value) =>
        await budget.store(
          async () =>
            await Result.gen(() =>
              writeFieldValue({
                safeDb,
                authority: memberRole,
                workspaceId,
                userId: user.id,
                recordAuditEvent,
                entityId,
                propertyId,
                content: { version: 1, type: "text", value },
                expectedFieldId: fieldId,
              }),
            ),
        ),
    });
    if (Result.isError(settled)) {
      return Result.err(settled.error);
    }
    const { stoppedAfter, ...counts } = settled.value;
    return Result.ok({
      ...counts,
      // Out of time, the next call goes on with the first cell not reached.
      nextCursor:
        stoppedAfter === null ? nextCursor : cursorAfter(stoppedAfter),
    });
  },
);

export default cellsTranslate;
