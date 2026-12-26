import { Result } from "better-result";
import * as v from "valibot";

import type { Fetch } from "@/connection/http";
import type { AccessTokenSource } from "@/connection/session";
import { ApiRequestError, requestApi } from "@/state/api-request";

const savedChatFileSchema = v.object({
  entityId: v.string(),
  workspaceId: v.string(),
});

/** Saving copies the file and derives its previews, as an upload does. */
const CHAT_FILE_SAVE_TIMEOUT_MS = 60_000;

/**
 * The matter's documents changed during the save. "Try again" is all there is
 * to do, and the sheet's own translated notice says it, so the server's
 * English words are left out.
 */
const SAVE_CONFLICT_CODE = "conflict";

type SaveChatFileOptions = {
  readonly destinationWorkspaceId: string;
  readonly fetch: Fetch;
  readonly fileId: string;
  readonly source: AccessTokenSource;
  readonly threadId: string;
};

/**
 * Saves a file of a chat into a matter, at its top, as a document of its own.
 * A file already saved there answers with that document.
 */
export const saveChatFile = async ({
  destinationWorkspaceId,
  fetch,
  fileId,
  source,
  threadId,
}: SaveChatFileOptions) => {
  const saved = await requestApi({
    fetch,
    source,
    path: `/v1/chat/threads/${encodeURIComponent(threadId)}/files/${encodeURIComponent(fileId)}/document`,
    body: { workspaceId: destinationWorkspaceId, parentId: null },
    schema: savedChatFileSchema,
    timeoutMs: CHAT_FILE_SAVE_TIMEOUT_MS,
  });
  return saved.mapError((error) =>
    error._tag === "ApiRequestError" && error.code === SAVE_CONFLICT_CODE
      ? new ApiRequestError({
          message: error.message,
          status: error.status,
          code: error.code,
          refusal: error.refusal,
        })
      : error,
  );
};

const chatFileDocumentsSchema = v.object({
  documents: v.array(
    v.object({
      ...savedChatFileSchema.entries,
      fileId: v.string(),
      workspaceName: v.string(),
    }),
  ),
});

export type ChatFileDocument = v.InferOutput<
  typeof chatFileDocumentsSchema
>["documents"][number];

type ChatFileDocumentsOptions = Pick<
  SaveChatFileOptions,
  "fetch" | "source" | "threadId"
>;

/**
 * Where a thread's files were saved: one read, started once an answer shows a
 * file and shared by every answer on screen. A change replaces the whole
 * value, so the next read is a fresh one. Null when it could not be read:
 * saving stays on offer then, because saving a file again answers with its
 * document.
 */
export const createChatFileDocuments = ({
  fetch,
  source,
  threadId,
}: ChatFileDocumentsOptions) => {
  const load = async () => {
    const read = await requestApi({
      fetch,
      source,
      path: `/v1/chat/threads/${encodeURIComponent(threadId)}/file-documents`,
      schema: chatFileDocumentsSchema,
    });
    return Result.isOk(read) ? read.value.documents : null;
  };
  let started: { readonly documents: ReturnType<typeof load> } | undefined;
  return {
    // The held promise is the same one on every render.
    read: () => {
      started ??= { documents: load() };
      return started;
    },
  };
};

type DeliveredFileActionOptions = {
  /** Whether the person's role may add documents. */
  readonly canSave: boolean;
  /** Null while they are read, and when they could not be. */
  readonly documents: readonly ChatFileDocument[] | null;
  readonly fileId: string | null;
};

type DeliveredFileAction =
  | { readonly type: "none" }
  | { readonly type: "save"; readonly fileId: string }
  | { readonly type: "open"; readonly document: ChatFileDocument };

/**
 * What a delivered file offers: its document in the matter it was last saved
 * to, which the server lists first, else a save.
 */
export const deliveredFileAction = ({
  canSave,
  documents,
  fileId,
}: DeliveredFileActionOptions): DeliveredFileAction => {
  if (fileId === null) {
    return { type: "none" };
  }
  const document = documents?.find((saved) => saved.fileId === fileId);
  if (document !== undefined) {
    return { type: "open", document };
  }
  return canSave ? { type: "save", fileId } : { type: "none" };
};
