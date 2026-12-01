import { Result } from "better-result";
import { and, eq, isNull } from "drizzle-orm";
import * as v from "valibot";

import { chatThreads } from "@/api/db/schema";
import { resolveChatScope } from "@/api/handlers/chat/chat-scope";
import { readableChatThreadPredicate } from "@/api/handlers/chat/thread-shares/access";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { readWithdrawnCopyProjection } from "@/api/lib/case-law/withdrawn-copy-read";
import { THREAD_ARTEFACT_PROVENANCE_SELECTION } from "@/api/lib/chat/artefact-provenance";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

const config = {
  effect: "unverified",
  contract: "patch",
  // `chat` has no dedicated read verb yet (see packages/permissions); the
  // sibling read endpoints (get-messages, get-threads) gate on `create`, so
  // this by-id title read follows the same convention.
  permissions: { chat: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "chat_thread_ui" },
  params: v.object({ threadId: resourceIdSchema("chatThread") }),
  query: v.object({ workspaceId: v.optional(resourceIdSchema("workspace")) }),
} satisfies HandlerConfig;

// Returns just a chat thread's title, scoped to the caller's org, the
// threads they own or that are shared with them, and the workspace. Kept as its own slice so shared chrome (the breadcrumb) can read
// a single thread's title by id without paging the grouped-threads list; a
// missing thread is a 404, never an empty title.
const getThreadTitle = createSafeRootHandler(
  config,
  async function* ({
    getWorkspaceAccess,
    query: { workspaceId },
    params,
    safeDb,
    session,
    user,
  }) {
    const scope = yield* resolveChatScope({
      admitted: "active-or-archived",
      getWorkspaceAccess,
      workspaceId,
    });

    const [existing] = yield* Result.await(
      safeDb((tx) =>
        tx
          .select({
            title: chatThreads.title,
            titleSource: chatThreads.titleSource,
            ...THREAD_ARTEFACT_PROVENANCE_SELECTION,
            subjectDecisionId: chatThreads.subjectDecisionId,
          })
          .from(chatThreads)
          .where(
            and(
              eq(chatThreads.id, params.threadId),
              readableChatThreadPredicate({
                organizationId: session.activeOrganizationId,
                userId: user.id,
              }),
              scope.scope === "workspace"
                ? eq(chatThreads.workspaceId, scope.workspaceId)
                : isNull(chatThreads.workspaceId),
            ),
          )
          .limit(1),
      ),
    );

    if (!existing) {
      return Result.err(
        new HandlerError({
          status: 404,
          message: "Chat thread not found",
        }),
      );
    }

    const projection = yield* Result.await(
      Result.tryPromise(async () =>
        readWithdrawnCopyProjection({ values: existing }),
      ),
    );
    return Result.ok({ title: projection.thread(existing).title });
  },
);

export default getThreadTitle;
