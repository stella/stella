import { panic } from "better-result";
import { eq } from "drizzle-orm";

import { RESOURCE_TYPE, resourceRef } from "@stll/api-contract";

import { chatMessages } from "@/api/db/schema";
import {
  chatMessageContentFromMessage,
  chatMessageFromPersisted,
} from "@/api/handlers/chat/chat-message-parts";
import type { SafeId } from "@/api/lib/branded-types";
import type { TestDatabase } from "@/api/tests/security/test-utils";

/** Stores `workspaceId` as the matter a run of a stored answer read. */
export const storeAnswerMatter = async ({
  messageId,
  testDb,
  workspaceId,
}: {
  messageId: SafeId<"chatMessage">;
  testDb: TestDatabase;
  workspaceId: SafeId<"workspace">;
}): Promise<void> => {
  const stored =
    (
      await testDb
        .select({
          content: chatMessages.content,
          id: chatMessages.id,
          role: chatMessages.role,
        })
        .from(chatMessages)
        .where(eq(chatMessages.id, messageId))
    ).at(0) ?? panic("No stored answer");
  const answer = chatMessageFromPersisted(stored);
  await testDb
    .update(chatMessages)
    .set({
      content: chatMessageContentFromMessage({
        ...answer,
        metadata: {
          ...answer.metadata,
          refContext: {
            version: 2,
            entities: [],
            refs: [],
            unresolvedInputs: [],
            workspaceScope: [
              resourceRef({ type: RESOURCE_TYPE.WORKSPACE, id: workspaceId }),
            ],
          },
        },
      }),
    })
    .where(eq(chatMessages.id, messageId));
};
