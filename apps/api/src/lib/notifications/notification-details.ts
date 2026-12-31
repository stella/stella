import { panic } from "better-result";
import { and, eq } from "drizzle-orm";

import {
  NOTIFICATION_ENTITY_TYPE,
  NOTIFICATION_KIND,
} from "@stll/api-contract/notifications";
import type {
  NotificationEntityType,
  NotificationKind,
  NotificationMetadataValue,
} from "@stll/api-contract/notifications";
import { NOTIFICATION_DETAIL_FIELD } from "@stll/transactional/push/notification-details";
import type {
  NotificationDetail,
  NotificationDetailField,
  NotificationDetails,
} from "@stll/transactional/push/notification-details";

import {
  chatThreads,
  desktopEditSessions,
  entities,
  organizationSettings,
  reportExports,
  templates,
  workspaces,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { retainedRecoveryDraft } from "@/api/lib/entities/retained-drafts";
import {
  brandPersistedChatThreadId,
  brandPersistedDesktopEditSessionId,
  brandPersistedEntityId,
  brandPersistedReportExportId,
} from "@/api/lib/safe-id-boundaries";

/** Longest a single detail is shown, in characters, before it is cut. */
export const NOTIFICATION_DETAIL_MAX_LENGTH = 120;

/** The notification row's parts details are read from. */
export type NotificationDetailSource = {
  organizationId: SafeId<"organization">;
  kind: NotificationKind;
  metadata: NotificationMetadataValue;
  workspaceId: SafeId<"workspace"> | null;
  entityType: NotificationEntityType | null;
  entityId: string | null;
};

/**
 * One line of plain text at most `NOTIFICATION_DETAIL_MAX_LENGTH`
 * characters: line breaks and control characters become spaces, so a title
 * cannot add lines to an alert, and a cut value ends in an ellipsis.
 */
const capNotificationDetail = (value: string): string => {
  const flat = value.replaceAll(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, " ").trim();
  const characters = Array.from(flat);
  return characters.length <= NOTIFICATION_DETAIL_MAX_LENGTH
    ? flat
    : `${characters
        .slice(0, NOTIFICATION_DETAIL_MAX_LENGTH - 1)
        .join("")
        .trimEnd()}…`;
};

const metadataText = (
  metadata: NotificationMetadataValue,
  key: string,
): string | undefined => {
  const value = Object.hasOwn(metadata, key) ? metadata[key] : undefined;
  return typeof value === "string" ? value : undefined;
};

const firstValue = async (
  rows: Promise<readonly { value: string | null }[]>,
): Promise<string | undefined> => (await rows).at(0)?.value ?? undefined;

const matterName = async (
  tx: Transaction,
  workspaceId: SafeId<"workspace"> | null,
) =>
  workspaceId === null
    ? undefined
    : await firstValue(
        tx
          .select({ value: workspaces.name })
          .from(workspaces)
          .where(eq(workspaces.id, workspaceId))
          .limit(1),
      );

const entityName = async (tx: Transaction, entityId: string) =>
  await firstValue(
    tx
      .select({ value: entities.name })
      .from(entities)
      .where(eq(entities.id, brandPersistedEntityId(entityId)))
      .limit(1),
  );

const chatTitle = async (tx: Transaction, threadId: string) =>
  await firstValue(
    tx
      .select({ value: chatThreads.title })
      .from(chatThreads)
      .where(eq(chatThreads.id, brandPersistedChatThreadId(threadId)))
      .limit(1),
  );

const draftName = async (tx: Transaction, sessionId: string) =>
  await firstValue(
    tx
      .select({ value: desktopEditSessions.fileName })
      .from(desktopEditSessions)
      .where(
        and(
          eq(
            desktopEditSessions.id,
            brandPersistedDesktopEditSessionId(sessionId),
          ),
          retainedRecoveryDraft(),
        ),
      )
      .limit(1),
  );

// A stored template has the name its organization gave it; a built-in one
// is named in English only, so it is left out rather than shown untranslated.
const reportName = async (tx: Transaction, exportId: string) => {
  const [row] = await tx
    .select({ templateRef: reportExports.templateRef })
    .from(reportExports)
    .where(eq(reportExports.id, brandPersistedReportExportId(exportId)))
    .limit(1);
  if (row?.templateRef.type !== "stored") {
    return undefined;
  }
  return await firstValue(
    tx
      .select({ value: templates.name })
      .from(templates)
      .where(eq(templates.id, row.templateRef.templateId))
      .limit(1),
  );
};

/** The entity's own name when the row points at the entity type given. */
const pointedName = async (
  tx: Transaction,
  source: NotificationDetailSource,
  type: NotificationEntityType,
  read: (tx: Transaction, id: string) => Promise<string | undefined>,
) =>
  source.entityType === type && source.entityId !== null
    ? await read(tx, source.entityId)
    : undefined;

const pointedChatTitle = async (
  tx: Transaction,
  source: NotificationDetailSource,
) =>
  await pointedName(
    tx,
    source,
    NOTIFICATION_ENTITY_TYPE.CHAT_THREAD,
    chatTitle,
  );

type DetailPlan = readonly [NotificationDetailField, string | undefined][];

const detailPlan = async (
  tx: Transaction,
  source: NotificationDetailSource,
): Promise<DetailPlan> => {
  const { kind, metadata } = source;
  switch (kind) {
    case NOTIFICATION_KIND.MENTION:
      return [
        [
          NOTIFICATION_DETAIL_FIELD.ITEM,
          (await pointedName(
            tx,
            source,
            NOTIFICATION_ENTITY_TYPE.ENTITY,
            entityName,
          )) ??
            (await pointedName(
              tx,
              source,
              NOTIFICATION_ENTITY_TYPE.DOCUMENT,
              entityName,
            )) ??
            (await pointedName(
              tx,
              source,
              NOTIFICATION_ENTITY_TYPE.TASK,
              entityName,
            )),
        ],
        [NOTIFICATION_DETAIL_FIELD.CHAT, await pointedChatTitle(tx, source)],
        [
          NOTIFICATION_DETAIL_FIELD.MENTIONED_BY,
          metadataText(metadata, "actorName"),
        ],
      ];
    case NOTIFICATION_KIND.COMMENT:
      return [
        [
          NOTIFICATION_DETAIL_FIELD.TASK,
          await pointedName(
            tx,
            source,
            NOTIFICATION_ENTITY_TYPE.TASK,
            entityName,
          ),
        ],
        [
          NOTIFICATION_DETAIL_FIELD.COMMENT_BY,
          metadataText(metadata, "actorName"),
        ],
      ];
    case NOTIFICATION_KIND.CHAT_COMMENT:
      return [
        [NOTIFICATION_DETAIL_FIELD.CHAT, await pointedChatTitle(tx, source)],
        [
          NOTIFICATION_DETAIL_FIELD.COMMENT_BY,
          metadataText(metadata, "actorName"),
        ],
      ];
    case NOTIFICATION_KIND.CHAT_SHARED:
      return [
        [NOTIFICATION_DETAIL_FIELD.CHAT, await pointedChatTitle(tx, source)],
        [
          NOTIFICATION_DETAIL_FIELD.SHARED_BY,
          metadataText(metadata, "actorName"),
        ],
      ];
    case NOTIFICATION_KIND.TASK_ASSIGNED:
      return [
        [
          NOTIFICATION_DETAIL_FIELD.TASK,
          await pointedName(
            tx,
            source,
            NOTIFICATION_ENTITY_TYPE.TASK,
            entityName,
          ),
        ],
        [
          NOTIFICATION_DETAIL_FIELD.ASSIGNED_BY,
          metadataText(metadata, "actorName"),
        ],
      ];
    // What an item of the Inbox says stays there, and what an email held stays
    // in its matter's list.
    case NOTIFICATION_KIND.INBOUND_EMAIL_REFUSED:
    case NOTIFICATION_KIND.INBOX_ITEM_PASSED_ON:
    case NOTIFICATION_KIND.REQUEST_ACCEPTED:
    case NOTIFICATION_KIND.REQUEST_DECLINED:
    case NOTIFICATION_KIND.REQUEST_REOPENED:
      return [];
    case NOTIFICATION_KIND.REPORT_EXPORT_SUCCEEDED:
    case NOTIFICATION_KIND.REPORT_EXPORT_FAILED:
      return [
        [
          NOTIFICATION_DETAIL_FIELD.REPORT,
          await pointedName(
            tx,
            source,
            NOTIFICATION_ENTITY_TYPE.REPORT_EXPORT,
            reportName,
          ),
        ],
      ];
    case NOTIFICATION_KIND.LOCAL_RUN_LIMIT_RESET:
      return [
        [NOTIFICATION_DETAIL_FIELD.CHAT, await pointedChatTitle(tx, source)],
      ];
    case NOTIFICATION_KIND.DRAFT_KEPT:
      return [
        [
          NOTIFICATION_DETAIL_FIELD.ITEM,
          await pointedName(
            tx,
            source,
            NOTIFICATION_ENTITY_TYPE.RECOVERY_DRAFT,
            draftName,
          ),
        ],
      ];
    case NOTIFICATION_KIND.ANNOUNCEMENT:
      return [
        [
          NOTIFICATION_DETAIL_FIELD.ANNOUNCEMENT,
          metadataText(metadata, "title"),
        ],
      ];
    default:
      kind satisfies never;
      return panic("Unknown notification kind", { kind });
  }
};

/**
 * What an email or push alert may say a notification is about: the one
 * place that decides between details and none.
 *
 * Read at send time, inside the recipient's own row security, so a later
 * "no details" setting covers everything not yet sent and nothing is named
 * that the recipient could not open in stella. Null when the organization
 * keeps details out; otherwise the item, who caused it and its matter, each
 * capped, with anything unreadable left out.
 */
export const readNotificationDetails = async (
  tx: Transaction,
  source: NotificationDetailSource,
): Promise<NotificationDetails> => {
  const [settings] = await tx
    .select({ hidden: organizationSettings.notificationDetailsHidden })
    .from(organizationSettings)
    .where(eq(organizationSettings.organizationId, source.organizationId))
    .limit(1);
  if (settings?.hidden === true) {
    return null;
  }
  const plan: DetailPlan = [
    ...(await detailPlan(tx, source)),
    [
      NOTIFICATION_DETAIL_FIELD.MATTER,
      await matterName(tx, source.workspaceId),
    ],
  ];
  return plan.flatMap(([field, value]): NotificationDetail[] => {
    const capped = value === undefined ? "" : capNotificationDetail(value);
    return capped === "" ? [] : [{ field, value: capped }];
  });
};
