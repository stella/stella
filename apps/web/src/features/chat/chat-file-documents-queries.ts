import { queryOptions } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";
import * as v from "valibot";

import { RESOURCE_TYPE } from "@stll/api-contract";

import { chatKeys } from "@/features/chat/chat-query-contract";
import type { ChatThreadRef } from "@/features/chat/chat-thread-ref-types";
import { api } from "@/lib/api";
import { invokeAppOnlyWrite } from "@/lib/capabilities/capability-request";
import { STALE_TIME } from "@/lib/consts";
import { unwrapApiResponse } from "@/lib/errors/api";
import { parseSuccessBody } from "@/lib/files/queries";
import { toSafeId } from "@/lib/safe-id";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

type ChatFileDocumentsKey = {
  activeOrganizationId: string;
  threadRef: ChatThreadRef;
  userId: string;
};

/** Where the files of one chat were saved, for the documents the member may open. */
export const chatFileDocumentsOptions = ({
  activeOrganizationId,
  threadRef,
  userId,
}: ChatFileDocumentsKey) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: chatKeys.fileDocuments(activeOrganizationId, userId, threadRef),
      queryFn: async ({ signal }) => {
        const thread = api.chat.threads({ threadId: threadRef.threadId });
        return unwrapApiResponse(
          await thread["file-documents"].get({ fetch: { signal } }),
        );
      },
      staleTime: STALE_TIME.FIVE.MINUTES,
    }),
    {
      // A deleted or moved document leaves the list, and so does one in a
      // matter that is gone, renamed or closed to the member.
      resources: [
        RESOURCE_TYPE.CHAT_THREAD,
        RESOURCE_TYPE.ENTITY,
        RESOURCE_TYPE.WORKSPACE,
      ],
      scope: {
        type: "organization",
        organizationId: activeOrganizationId,
        userId,
      },
    },
  );

// Saving copies and re-derives the file, like an upload.
const CHAT_FILE_SAVE_TIMEOUT_MS = 60_000;

const CHAT_FILE_SAVE_RESPONSE_SCHEMA = v.object({
  fileId: v.pipe(v.string(), v.transform(toSafeId<"userFile">)),
  entityId: v.pipe(v.string(), v.transform(toSafeId<"entity">)),
  workspaceId: v.pipe(v.string(), v.transform(toSafeId<"workspace">)),
  workspaceName: v.string(),
});

type SavedChatFile = v.InferOutput<typeof CHAT_FILE_SAVE_RESPONSE_SCHEMA>;

type RememberSavedChatFileOptions = {
  chat: ChatFileDocumentsKey;
  queryClient: QueryClient;
  saved: SavedChatFile;
};

/**
 * Puts a finished save first in the chat's list, where the server lists it
 * too, so the card shows it whether or not the list can be read again.
 */
export const rememberSavedChatFile = async ({
  chat,
  queryClient,
  saved,
}: RememberSavedChatFileOptions) => {
  const options = chatFileDocumentsOptions(chat);
  // A read already on its way may answer from before the save.
  await queryClient.cancelQueries({
    queryKey: options.queryKey,
    exact: true,
  });
  queryClient.setQueryData(options.queryKey, (current) =>
    current === undefined
      ? { type: "partial" as const, documents: [saved] }
      : {
          type: current.type,
          documents: [
            saved,
            ...current.documents.filter(
              ({ fileId, workspaceId }) =>
                fileId !== saved.fileId || workspaceId !== saved.workspaceId,
            ),
          ],
        },
  );
};

type SaveChatFileInput = {
  fileId: string;
  parentId: string | null;
  threadId: ChatThreadRef["threadId"];
  workspaceId: string;
};

/** Copies one file of a chat into a matter as a document of its own. */
export const saveChatFile = async ({
  fileId,
  parentId,
  threadId,
  workspaceId,
}: SaveChatFileInput) =>
  await invokeAppOnlyWrite("chat.threads.files.document.create", async () =>
    parseSuccessBody(
      CHAT_FILE_SAVE_RESPONSE_SCHEMA,
      unwrapApiResponse(
        await api.chat
          .threads({ threadId })
          .files({ fileId: toSafeId<"userFile">(fileId) })
          .document.post(
            {
              workspaceId: toSafeId<"workspace">(workspaceId),
              parentId: parentId === null ? null : toSafeId<"entity">(parentId),
            },
            { fetch: { timeoutMs: CHAT_FILE_SAVE_TIMEOUT_MS } },
          ),
      ),
      "Invalid chat file save response",
    ),
  );
