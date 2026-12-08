import { Result } from "better-result";
import { and, eq, isNull } from "drizzle-orm";
import * as v from "valibot";

import { CHAT_THREAD_PLACEHOLDER_TITLE } from "@stll/api-contract/chat-thread-state";

import { defaultDatabaseRetry } from "@/api/db/safe-db";
import { chatThreads } from "@/api/db/schema";
import { resolveChatScope } from "@/api/handlers/chat/chat-scope";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Turn web search on or off for one of your own chat threads. Unlike " +
    "chat.threads.rename this is an upsert: when no thread exists under that " +
    "id it is created as an empty placeholder carrying the flag, so a draft " +
    "can record the setting before its first message is sent.",
  permissions: { chat: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    reason: "assistant_chat",
    consumesServices: false,
  },
  params: v.object({ threadId: resourceIdSchema("chatThread") }),
  query: v.object({ workspaceId: v.optional(resourceIdSchema("workspace")) }),
  body: v.object({ webSearchEnabled: v.boolean() }),
} satisfies HandlerConfig;

const updateThread = createSafeRootHandler(
  config,
  async function* ({
    getWorkspaceAccess,
    body,
    query: { workspaceId },
    params,
    safeDb,
    session,
    user,
    recordAuditEvent,
  }) {
    const scope = yield* resolveChatScope({
      admitted: "active",
      getWorkspaceAccess,
      workspaceId,
    });

    const result = yield* Result.await(
      safeDb(async (tx) => {
        const threadPredicate = () =>
          and(
            eq(chatThreads.id, params.threadId),
            eq(chatThreads.organizationId, session.activeOrganizationId),
            eq(chatThreads.userId, user.id),
            scope.scope === "workspace"
              ? eq(chatThreads.workspaceId, scope.workspaceId)
              : isNull(chatThreads.workspaceId),
          );

        const [existing] = await tx
          .select({
            id: chatThreads.id,
            webSearchEnabled: chatThreads.webSearchEnabled,
          })
          .from(chatThreads)
          .where(threadPredicate())
          .limit(1);

        if (existing) {
          await tx
            .update(chatThreads)
            .set({ webSearchEnabled: body.webSearchEnabled })
            .where(threadPredicate());

          await recordAuditEvent(tx, {
            action: AUDIT_ACTION.UPDATE,
            resourceType: AUDIT_RESOURCE_TYPE.CHAT_THREAD,
            resourceId: existing.id,
            workspaceId: scope.scope === "workspace" ? scope.workspaceId : null,
            changes: {
              webSearchEnabled: {
                old: existing.webSearchEnabled,
                new: body.webSearchEnabled,
              },
            },
          });

          return [{ id: existing.id }];
        }

        const resolvedWorkspaceId =
          scope.scope === "workspace" ? scope.workspaceId : null;
        const dataWorkspaceIds =
          scope.scope === "workspace" ? [scope.workspaceId] : [];

        const inserted = await tx
          .insert(chatThreads)
          .values({
            id: params.threadId,
            organizationId: session.activeOrganizationId,
            title: CHAT_THREAD_PLACEHOLDER_TITLE,
            userId: user.id,
            workspaceId: resolvedWorkspaceId,
            contextMatterIds: [],
            dataWorkspaceIds,
            webSearchEnabled: body.webSearchEnabled,
          })
          .onConflictDoNothing()
          .returning({ id: chatThreads.id });

        const insertedThread = inserted.at(0);
        if (insertedThread) {
          await recordAuditEvent(tx, {
            action: AUDIT_ACTION.CREATE,
            resourceType: AUDIT_RESOURCE_TYPE.CHAT_THREAD,
            resourceId: insertedThread.id,
            workspaceId: resolvedWorkspaceId,
            changes: {
              created: {
                old: null,
                new: {
                  webSearchEnabled: body.webSearchEnabled,
                },
              },
            },
          });

          return inserted;
        }

        const [racedExisting] = await tx
          .select({
            id: chatThreads.id,
            webSearchEnabled: chatThreads.webSearchEnabled,
          })
          .from(chatThreads)
          .where(threadPredicate())
          .limit(1);

        if (!racedExisting) {
          return [];
        }

        await tx
          .update(chatThreads)
          .set({ webSearchEnabled: body.webSearchEnabled })
          .where(threadPredicate());

        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.CHAT_THREAD,
          resourceId: racedExisting.id,
          workspaceId: resolvedWorkspaceId,
          changes: {
            webSearchEnabled: {
              old: racedExisting.webSearchEnabled,
              new: body.webSearchEnabled,
            },
          },
        });

        return [{ id: racedExisting.id }];
      }, defaultDatabaseRetry),
    );

    if (result.length === 0) {
      yield* Result.err(
        new HandlerError({
          status: 404,
          message: "Chat thread not found",
        }),
      );
    }

    return Result.ok({ webSearchEnabled: body.webSearchEnabled });
  },
);

export default updateThread;
