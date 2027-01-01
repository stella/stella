import { expect } from "bun:test";

import type { SafeDb } from "@/api/db/safe-db";
import { createForkThread } from "@/api/handlers/chat/fork/create";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

type ForkTestChatOptions = {
  organizationId: SafeId<"organization">;
  safeDb: SafeDb;
  threadId: SafeId<"chatThread">;
  /** The answer the copy ends at; the chat's last one when left out. */
  upToMessageId?: SafeId<"chatMessage">;
  userId: SafeId<"user">;
};

/** Copies a chat through the product's own handler and returns the copy. */
export const forkTestChat = async ({
  organizationId,
  safeDb,
  threadId,
  upToMessageId,
  userId,
}: ForkTestChatOptions): Promise<SafeId<"chatThread">> => {
  const newThreadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  const forkThread = createForkThread({
    flushSearchRepairs: async () => ({ failed: 0, repaired: 0 }),
  });
  const forked = await forkThread.handler(
    asTestRaw<Parameters<typeof forkThread.handler>[0]>({
      body: {
        newThreadId,
        ...(upToMessageId === undefined ? {} : { upToMessageId }),
      },
      getWorkspaceAccess: async () => null,
      memberRole: sessionMemberRole("owner"),
      params: { threadId },
      query: {},
      recordAuditEvent: async () => undefined,
      request: new Request("http://localhost/v1/chat/threads/fork"),
      route: "/v1/chat/threads/:threadId/fork" satisfies ApiRoutePath,
      safeDb,
      session: { activeOrganizationId: organizationId },
      user: { id: userId },
    }),
  );
  expect(forked).toMatchObject({ threadId: newThreadId });
  return newThreadId;
};
