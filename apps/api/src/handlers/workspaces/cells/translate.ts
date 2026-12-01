import { Result } from "better-result";
import { and, eq, inArray, sql } from "drizzle-orm";
import * as v from "valibot";

import { CELL_TRANSLATION_TOO_MANY_CODE } from "@stll/api-contract";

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
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { translateTaggedSegments } from "@/api/lib/document-translation/ai";
import type { TaggedTranslationSegment } from "@/api/lib/document-translation/ai";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  FIELD_VALUE_WRITE_PERMISSIONS,
  writeFieldValue,
} from "@/api/lib/fields/write-field";

import { keepsBracketMarks } from "./translate-marks";

const CELLS_MAX = 500;
const CHUNK_SIZE = 40;
const TIMEOUT_MS = 180_000;

const config = {
  contract: "patch",
  actionAdmission: { type: "handler", actionKind: "cells.translate" },
  contentDelivery: {
    type: "none",
    reason: "Returns translation counts rather than stored-file bytes.",
  },
  description:
    "Translate the text answers of a matter's AI columns into another " +
    "language, without re-running the extraction. Narrow it to rows with " +
    "entityIds and to columns with propertyIds. Each translated cell keeps " +
    "the original answer and its citations as a restorable override. " +
    "Consumes AI usage.",
  permissions: FIELD_VALUE_WRITE_PERMISSIONS,
  accountAccess: ACCOUNT_ACCESS.sandbox,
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
      v.pipe(v.array(resourceIdSchema("entity")), v.maxLength(CELLS_MAX)),
    ),
    propertyIds: v.optional(
      v.pipe(v.array(resourceIdSchema("property")), v.maxLength(CELLS_MAX)),
    ),
  }),
  requiresUsage: { actionType: "chat", modelTask: "chat" },
  aggregateMutation: {
    type: "independent",
    reason:
      "Writes each cell in its own writeFieldValue transaction, which takes the entity row and cell locks; no invariant spans cells.",
  },
} satisfies WorkspaceHandlerConfig;

const cellsTranslate = createSafeHandler(
  config,
  async function* ({
    body,
    managedAIResidency,
    memberRole,
    modelAdmission,
    orgAIConfig,
    orgAIConfigStatus,
    promptCachingEnabled,
    recordAuditEvent,
    request,
    safeDb,
    session,
    user,
    workspaceId,
  }) {
    if (orgAIConfigStatus === ORG_AI_CONFIG_STATUS.unreadable) {
      return Result.err(storedAIConfigUnreadableError());
    }

    const rows = yield* Result.await(
      safeDb((tx) =>
        tx
          .select({
            fieldId: fields.id,
            entityId: entities.id,
            propertyId: fields.propertyId,
            content: fields.content,
            tool: properties.tool,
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
            ),
          )
          .limit(CELLS_MAX + 1),
      ),
    );

    const cells = rows.flatMap((row) =>
      row.tool.type === "ai-model" && row.content.type === "text"
        ? [{ ...row, text: row.content.value }]
        : [],
    );
    if (cells.length > CELLS_MAX) {
      return Result.err(
        new HandlerError({
          status: 422,
          code: CELL_TRANSLATION_TOO_MANY_CODE,
          message: `At most ${CELLS_MAX} answers can be translated at once. Select fewer rows.`,
        }),
      );
    }

    const organizationId = session.activeOrganizationId;
    const context: BilingualAIContext = {
      admission: configuredModelAdmission({ modelAdmission }),
      organizationId,
      workspaceId,
      orgAIConfig,
      managedAIResidency,
      promptCachingEnabled,
      abortSignal: AbortSignal.any([
        request.signal,
        AbortSignal.timeout(TIMEOUT_MS),
      ]),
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
    const translate = async (segments: TaggedTranslationSegment[]) => {
      const chunks = [];
      for (let start = 0; start < segments.length; start += CHUNK_SIZE) {
        chunks.push(segments.slice(start, start + CHUNK_SIZE));
      }
      const results = await Promise.all(
        chunks.map(
          async (chunk) =>
            await translateTaggedSegments({
              segments: chunk,
              preceding: [],
              languages,
              context,
            }),
        ),
      );
      return new Map(results.flatMap((result) => [...result]));
    };

    const sourceById = new Map<string, string>(
      cells.map((cell) => [cell.fieldId, cell.text]),
    );
    const accepted = (translated: Map<string, string>) =>
      [...translated].filter(([id, text]) =>
        keepsBracketMarks(sourceById.get(id) ?? "", text),
      );

    const translated = yield* Result.await(
      Result.tryPromise({
        try: async () => {
          const first = new Map(
            accepted(
              await translate(
                cells.map((cell) => ({
                  id: cell.fieldId,
                  taggedText: cell.text,
                })),
              ),
            ),
          );
          // One retry for answers that came back missing or with a citation mark changed.
          const retry = cells.filter((cell) => !first.has(cell.fieldId));
          if (retry.length > 0) {
            for (const [id, text] of accepted(
              await translate(
                retry.map((cell) => ({
                  id: cell.fieldId,
                  taggedText: cell.text,
                })),
              ),
            )) {
              first.set(id, text);
            }
          }
          return first;
        },
        catch: (cause) =>
          new HandlerError({
            status: 502,
            code: "upstream_unavailable",
            message: "Could not translate the answers. Please try again.",
            cause,
          }),
      }),
    );

    let written = 0;
    let unchanged = 0;
    for (const cell of cells) {
      const text = translated.get(cell.fieldId);
      if (text === undefined) {
        continue;
      }
      if (text === cell.text) {
        unchanged += 1;
        continue;
      }
      const result = yield* writeFieldValue({
        safeDb,
        authority: memberRole,
        workspaceId,
        userId: user.id,
        recordAuditEvent,
        entityId: cell.entityId,
        propertyId: cell.propertyId,
        content: { version: 1, type: "text", value: text },
        expectedFieldId: cell.fieldId,
        flushSearchRepairs: false,
      });
      if (result.isOk()) {
        written += 1;
      }
    }

    return Result.ok({
      translated: written,
      unchanged,
      failed: cells.length - written - unchanged,
    });
  },
);

export default cellsTranslate;
