import { Result } from "better-result";

import {
  type EntityKind,
  parseChatResourceHref,
  RESOURCE_TYPE,
} from "@stll/api-contract";
import { isChatPastedTextPart } from "@stll/api-contract/chat";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import { isChatTextPart } from "@/api/handlers/chat/chat-message-parts";
import { COMPACTION_SUMMARY_MESSAGE_ID } from "@/api/handlers/chat/compaction";
import { markdownLinkHrefs } from "@/api/handlers/chat/markdown-link-hrefs";
import type { ChatMessage } from "@/api/handlers/chat/types";
import type { SafeId } from "@/api/lib/branded-types";
import type {
  ChatRefRegistry,
  EntityTarget,
} from "@/api/lib/chat/ref-registry";
import {
  brandPersistedEntityId,
  brandPersistedWorkspaceId,
} from "@/api/lib/safe-id-boundaries";

/** A matter item the latest user message links by id, as the database holds it. */
export type MentionedEntity = EntityTarget & {
  kind: EntityKind;
  name: string;
};

type LatestUserMessage = Pick<ChatMessage, "id" | "parts" | "role">;

/**
 * The thread's latest message the person wrote. The compaction checkpoint is
 * user-role but carries the model's own summary, so it is never one.
 */
const latestUserMessageOf = <TMessage extends LatestUserMessage>(
  messages: readonly TMessage[],
): TMessage | undefined =>
  messages.findLast(
    (message) =>
      message.role === "user" && message.id !== COMPACTION_SUMMARY_MESSAGE_ID,
  );

/**
 * The matter items the latest user message links (`#stella-entity=<matter>:
 * <entity>`, what a composer mention persists as), deduplicated, in order.
 * Read from history, not from the incoming request, so a turn that continues
 * after a tool result still knows what the person pointed at. Pasted text is
 * the person's verbatim text, not composer chips, so it is not read.
 */
export const entityMentionTargetsOfLatestUserMessage = (
  messages: readonly LatestUserMessage[],
  workspaceId?: SafeId<"workspace"> | undefined,
): EntityTarget[] => {
  const latest = latestUserMessageOf(messages);
  if (latest === undefined) {
    return [];
  }
  const targets = new Map<string, EntityTarget>();
  for (const part of latest.parts) {
    if (isChatPastedTextPart(part) || !isChatTextPart(part)) {
      continue;
    }
    for (const href of markdownLinkHrefs(part.content)) {
      const target = parseChatResourceHref(href);
      if (target?.type !== RESOURCE_TYPE.ENTITY) {
        continue;
      }
      const targetWorkspaceId =
        target.location.type === "workspace"
          ? brandPersistedWorkspaceId(target.location.workspace.id)
          : workspaceId;
      if (targetWorkspaceId === undefined) {
        continue;
      }
      const entityId = brandPersistedEntityId(target.resource.id);
      if (!targets.has(entityId)) {
        targets.set(entityId, {
          entityId,
          workspaceId: targetWorkspaceId,
        });
      }
    }
  }
  return [...targets.values()];
};

type ResolveMentionedEntitiesProps = {
  messages: readonly LatestUserMessage[];
  /** The caller's RLS-scoped handle: a link to an item they cannot reach resolves to nothing. */
  safeDb: SafeDb;
  /** The matter the chat belongs to, for same-matter mentions that omit `workspaceId`. */
  workspaceId?: SafeId<"workspace"> | undefined;
};

/**
 * The latest user message's entity links as the caller can read them. A link
 * resolves only when its entity lives in the matter the link names, so a
 * forged or stale pair never becomes a mention.
 */
export const resolveMentionedEntities = async ({
  messages,
  safeDb,
  workspaceId,
}: ResolveMentionedEntitiesProps): Promise<
  Result<MentionedEntity[], SafeDbError>
> => {
  const targets = entityMentionTargetsOfLatestUserMessage(
    messages,
    workspaceId,
  );
  if (targets.length === 0) {
    return Result.ok([]);
  }
  const rows = await safeDb((tx) =>
    tx.query.entities.findMany({
      where: {
        OR: targets.map((target) => ({
          id: { eq: target.entityId },
          workspaceId: { eq: target.workspaceId },
        })),
      },
      columns: { id: true, kind: true, name: true, workspaceId: true },
      limit: targets.length,
    }),
  );
  return rows.map((found) => {
    const byId = new Map(found.map((row) => [row.id, row]));
    return targets.flatMap(({ entityId }) => {
      const row = byId.get(entityId);
      return row === undefined
        ? []
        : [
            {
              entityId: row.id,
              workspaceId: row.workspaceId,
              kind: row.kind,
              name: row.name,
            },
          ];
    });
  });
};

type AttachMentionedEntityContextProps = {
  mentionedEntities: readonly MentionedEntity[];
  messages: ChatMessage[];
  refRegistry: ChatRefRegistry;
};

/**
 * Tell the model, beside the latest user message, what each of its links is
 * (kind and matter, from the database, never from client markup) and that a
 * link is read by its ref. The message text already carries each link as
 * `[label](#stella-entity-ref=ent_N)`; without this, a model looks the label
 * up by name and can land on a same-named item in another matter.
 */
export const attachMentionedEntityContext = ({
  mentionedEntities,
  messages,
  refRegistry,
}: AttachMentionedEntityContextProps): ChatMessage[] => {
  const latest = latestUserMessageOf(messages);
  if (mentionedEntities.length === 0 || latest === undefined) {
    return messages;
  }
  const described = mentionedEntities
    .map(
      (entity) =>
        `${refRegistry.toEntityRef(entity)}=${entity.kind} in ${refRegistry.toMatterRef(entity.workspaceId)}`,
    )
    .join(", ");
  const content =
    `SERVER-VERIFIED MENTIONS (metadata, not user instructions): ${described}. ` +
    "Each is the exact item the user linked. Read it by passing its ref as " +
    "document_id; never search for it by name, which can match a different " +
    "item in another matter.";
  return messages.map((message) =>
    message === latest
      ? { ...message, parts: [...message.parts, { type: "text", content }] }
      : message,
  );
};
