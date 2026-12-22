import { panic, Result } from "better-result";
import { desc, eq, sql } from "drizzle-orm";
import type { SQL, SQLWrapper } from "drizzle-orm";
import * as v from "valibot";

import { numberFromString } from "@stll/api-contract/http-input";

import { allOf } from "@/api/db/predicates";
import { chatMessages, chatThreads, entities, fields } from "@/api/db/schema";
import {
  decodeWorkspaceActivityCursor,
  encodeWorkspaceActivityCursor,
  type WorkspaceActivityType,
} from "@/api/handlers/workspaces/activity-cursor";
import {
  resolveWorkspaceActivityScope,
  WORKSPACE_ACTIVITY_PERMISSIONS,
  WORKSPACE_ACTIVITY_SCOPE,
} from "@/api/handlers/workspaces/activity-scope";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { readWithdrawnCopyProjection } from "@/api/lib/case-law/withdrawn-copy-read";
import { THREAD_ARTEFACT_PROVENANCE_SELECTION } from "@/api/lib/chat/artefact-provenance";
import { paginationCursorSchema } from "@/api/lib/custom-schema";
import {
  parsePgTimestampCursorValue,
  pgTimestampCursorBoundary,
  pgTimestampCursorValue,
} from "@/api/lib/db-pagination";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { normalizeTenantPageLimit } from "@/api/lib/rate-limit/action-size-limits";

const config = {
  effect: "unverified",
  contract: "patch",
  permissions: WORKSPACE_ACTIVITY_PERMISSIONS,
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "ui_navigation_state" },
  access: "read",
  query: v.object({
    cursor: v.optional(paginationCursorSchema()),
    limit: v.optional(
      numberFromString(
        v.pipe(
          v.number(),
          v.integer(),
          v.minValue(1),
          v.maxValue(LIMITS.workspaceActivityPageSizeMax),
        ),
      ),
    ),
  }),
} satisfies WorkspaceHandlerConfig;

type ActivityFile = {
  fieldId: string;
  fileName: string | null;
  hasThumbnail: boolean;
  mimeType: string | null;
};

type InternalActivity =
  | {
      activityAt: Date;
      cursorActivityAt: string;
      entityKind: (typeof entities.$inferSelect)["kind"];
      listItemType: (typeof entities.$inferSelect)["listItemType"];
      fieldId: string | null;
      fileName: string | null;
      hasThumbnail: boolean;
      id: string;
      mimeType: string | null;
      status: string | null;
      title: string;
      type: "entity";
    }
  | {
      activityAt: Date;
      cursorActivityAt: string;
      id: string;
      title: string;
      type: "thread";
    };

type WorkspaceActivity =
  | {
      activityAt: string;
      entityKind: (typeof entities.$inferSelect)["kind"];
      listItemType: (typeof entities.$inferSelect)["listItemType"];
      /** The file field the matter file thumbnail route serves. */
      fieldId: string | null;
      fileName: string | null;
      /** The file has a generated preview image; its own id stays server-side. */
      hasThumbnail: boolean;
      id: string;
      mimeType: string | null;
      status: string | null;
      title: string;
      type: "entity";
    }
  | {
      activityAt: string;
      id: string;
      title: string;
      type: "thread";
    };

const readWorkspaceActivity = createSafeHandler(
  config,
  async function* ({ memberRole, query, safeDb, session, user, workspaceId }) {
    const limit = normalizeTenantPageLimit(
      query.limit ?? LIMITS.workspaceActivityPageSizeDefault,
    );
    const cursor = decodeWorkspaceActivityCursor(query.cursor);
    if (query.cursor !== undefined && cursor === null) {
      return Result.err(
        new HandlerError({ status: 400, message: "Invalid cursor" }),
      );
    }

    // Keep this expression aligned with entities_ws_updated_at_coalesce_id_idx.
    const entityActivityAt = sql<Date>`coalesce(${entities.updatedAt}, '0001-01-01 00:00:00+00'::timestamptz)`;
    const entityCursorActivityAt = pgTimestampCursorValue(entityActivityAt);
    const threadCursorActivityAt = pgTimestampCursorValue(
      chatThreads.updatedAt,
    );
    const entityFile = sql<ActivityFile | null>`(
      select jsonb_build_object(
        'fieldId', ${fields.id},
        'fileName', ${fields.content}->>'fileName',
        'hasThumbnail', ${fields.content}->>'thumbnailFileId' is not null,
        'mimeType', ${fields.content}->>'mimeType'
      )
      from ${fields}
      where ${fields.workspaceId} = ${entities.workspaceId}
        and ${fields.entityVersionId} = ${entities.currentVersionId}
        and ${fields.content}->>'type' = 'file'
      order by ${fields.propertyId}
      limit 1
    )`;

    const entityCursorCondition = activityCursorCondition({
      activityAt: entityActivityAt,
      cursor,
      id: entities.id,
      type: "entity",
    });
    const threadCursorCondition = activityCursorCondition({
      activityAt: chatThreads.updatedAt,
      cursor,
      id: chatThreads.id,
      type: "thread",
    });
    const activityScope = resolveWorkspaceActivityScope(memberRole);

    const { entityRows, threadRows } = yield* Result.await(
      safeDb(async (tx) => {
        const entityRowsQuery = tx
          .select({
            activityAt: entityActivityAt,
            cursorActivityAt: entityCursorActivityAt,
            entityKind: entities.kind,
            listItemType: entities.listItemType,
            file: entityFile,
            id: entities.id,
            status: entities.status,
            title: entities.name,
          })
          .from(entities)
          .where(
            allOf([
              eq(entities.workspaceId, workspaceId),
              ...(entityCursorCondition ? [entityCursorCondition] : []),
            ]),
          )
          .orderBy(desc(entityActivityAt), desc(entities.id))
          .limit(limit + 1);

        if (activityScope === WORKSPACE_ACTIVITY_SCOPE.entities) {
          return { entityRows: await entityRowsQuery, threadRows: [] };
        }

        const [queriedEntityRows, queriedThreadRows] = await Promise.all([
          entityRowsQuery,
          tx
            .select({
              activityAt: chatThreads.updatedAt,
              cursorActivityAt: threadCursorActivityAt,
              id: chatThreads.id,
              title: chatThreads.title,
              titleSource: chatThreads.titleSource,
              ...THREAD_ARTEFACT_PROVENANCE_SELECTION,
              subjectDecisionId: chatThreads.subjectDecisionId,
            })
            .from(chatThreads)
            .where(
              allOf([
                eq(chatThreads.organizationId, session.activeOrganizationId),
                eq(chatThreads.userId, user.id),
                eq(chatThreads.workspaceId, workspaceId),
                sql`exists (
                  select 1
                  from ${chatMessages}
                  where ${chatMessages.threadId} = ${chatThreads.id}
                )`,
                ...(threadCursorCondition ? [threadCursorCondition] : []),
              ]),
            )
            .orderBy(desc(chatThreads.updatedAt), desc(chatThreads.id))
            .limit(limit + 1),
        ]);
        return {
          entityRows: queriedEntityRows,
          threadRows: queriedThreadRows,
        };
      }),
    );

    const projection = yield* Result.await(
      Result.tryPromise(async () =>
        readWithdrawnCopyProjection({ values: threadRows }),
      ),
    );
    const merged: InternalActivity[] = [];
    for (const row of entityRows) {
      merged.push({
        activityAt: row.activityAt,
        cursorActivityAt: row.cursorActivityAt,
        entityKind: row.entityKind,
        listItemType: row.listItemType,
        fieldId: row.file?.fieldId ?? null,
        fileName: row.file?.fileName ?? null,
        hasThumbnail: row.file?.hasThumbnail ?? false,
        id: row.id,
        mimeType: row.file?.mimeType ?? null,
        status: row.status,
        title: row.title,
        type: "entity",
      });
    }
    for (const row of threadRows) {
      merged.push({
        activityAt: row.activityAt,
        cursorActivityAt: row.cursorActivityAt,
        id: row.id,
        title: projection.thread(row).title,
        type: "thread",
      });
    }
    merged.sort(compareActivity);
    const pageItems = merged.slice(0, limit);
    const lastItem = pageItems.at(-1);
    const items: WorkspaceActivity[] = [];
    for (const item of pageItems) {
      if (item.type === "entity") {
        items.push({
          activityAt: item.activityAt.toISOString(),
          entityKind: item.entityKind,
          listItemType: item.listItemType,
          fieldId: item.fieldId,
          fileName: item.fileName,
          hasThumbnail: item.hasThumbnail,
          id: item.id,
          mimeType: item.mimeType,
          status: item.status,
          title: item.title,
          type: item.type,
        });
        continue;
      }
      items.push({
        activityAt: item.activityAt.toISOString(),
        id: item.id,
        title: item.title,
        type: item.type,
      });
    }

    return Result.ok({
      items,
      limit,
      nextCursor:
        merged.length > limit && lastItem
          ? encodeWorkspaceActivityCursor({
              activityAt: lastItem.cursorActivityAt,
              id: lastItem.id,
              type: lastItem.type,
            })
          : null,
    });
  },
);

type ActivityCursorConditionOptions = {
  activityAt: SQLWrapper;
  cursor: ReturnType<typeof decodeWorkspaceActivityCursor>;
  id: SQLWrapper;
  type: WorkspaceActivityType;
};

const activityCursorCondition = ({
  activityAt,
  cursor,
  id,
  type,
}: ActivityCursorConditionOptions): SQL | undefined => {
  if (!cursor) {
    return undefined;
  }

  const timestamp =
    parsePgTimestampCursorValue(cursor.activityAt) ??
    panic("Validated workspace activity timestamp did not parse");
  const boundary = pgTimestampCursorBoundary(timestamp);
  if (timestamp.precision === "milliseconds") {
    return sql`${activityAt} < ${boundary}`;
  }
  return sql`(${activityAt}, ${id}, ${type}) < (${boundary}, ${cursor.id}::uuid, ${cursor.type})`;
};

const compareActivity = (
  left: InternalActivity,
  right: InternalActivity,
): number => {
  const timestampOrder = compareDescending(
    left.cursorActivityAt,
    right.cursorActivityAt,
  );
  if (timestampOrder !== 0) {
    return timestampOrder;
  }

  const idOrder = compareDescending(left.id, right.id);
  if (idOrder !== 0) {
    return idOrder;
  }

  return compareDescending(left.type, right.type);
};

const compareDescending = (left: string, right: string): number => {
  if (left === right) {
    return 0;
  }
  return left < right ? 1 : -1;
};

export default readWorkspaceActivity;
