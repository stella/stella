import { Result } from "better-result";

import {
  chatFileSource,
  isChatFileMimeType,
} from "@stll/api-contract/chat-file-types";
import { legalFileFormat } from "@stll/api-contract/document-format";

import {
  getChatAttachmentFilename,
  getChatAttachmentMimeType,
  getChatAttachmentUrl,
  getUserFileIdFromAttachmentPart,
  isChatAttachmentPart,
} from "@/api/handlers/chat/chat-message-parts";
import type { ChatMessage, ChatPart } from "@/api/handlers/chat/types";
import type { SafeId } from "@/api/lib/branded-types";
import { validateDataUrl } from "@/api/lib/data-url";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { FILE_SIZE_LIMIT_BYTES, LIMITS } from "@/api/lib/limits";
import { isUserFileUrl } from "@/api/lib/user-files/types";

export const CHAT_MAX_FILE_BYTES = FILE_SIZE_LIMIT_BYTES.chatContextFile;

/** Preserve the wire MIME for data URL validation, then scan and store a recognized legal format under its registered MIME. */
export const chatUploadMimeType = (file: {
  fileName: string | undefined;
  mimeType: string;
}) => legalFileFormat(file.mimeType, file.fileName)?.mimeType ?? file.mimeType;

/** Whether a chat attachment MIME type hydrates to plain text instead of raw bytes. */
export const isPlainTextChatFileMimeType = (mimeType: string): boolean => {
  const source = chatFileSource(mimeType);
  return source !== undefined && source !== "native";
};

/** Whether a chat attachment is a native binary file (PDF or image) whose text is not inlined. */
export const isNativeChatFile = (file: {
  fileName: string | undefined;
  mimeType: string;
}): boolean => chatFileSource(chatUploadMimeType(file)) === "native";

/**
 * Whether `hydrateMessages` inlines extracted text for an attached file on a
 * computer turn (in addition to its folder path line). PDFs and images stay a
 * line only; plain-text-extractable files also have their text inlined.
 */
export const localRunInlinesAttachmentText = (file: {
  fileName: string | undefined;
  mimeType: string;
}): boolean => isPlainTextChatFileMimeType(chatUploadMimeType(file));

export type StoredFileRef = {
  id: SafeId<"userFile">;
  mediaType: string;
};

export type StoredChatFile = {
  id: SafeId<"userFile">;
  threadId: SafeId<"chatThread">;
  mimeType: string;
};

export const validateChatFileParts = ({
  parts,
}: {
  parts: ChatMessage["parts"];
}): Result<StoredFileRef[], HandlerError<400>> => {
  const storedFileRefs: StoredFileRef[] = [];
  let filePartCount = 0;

  for (const part of parts) {
    if (!isChatAttachmentPart(part)) {
      continue;
    }

    filePartCount += 1;
    const mimeType = getChatAttachmentMimeType(part);
    const url = getChatAttachmentUrl(part);

    if (filePartCount > LIMITS.chatContextFilesPerMessage) {
      return Result.err(
        new HandlerError({
          status: 400,
          message: "Too many chat attachments in a single message",
        }),
      );
    }

    if (url.startsWith("data:")) {
      const dataUrlResult = validateDataUrl({
        expectedMimeType: mimeType,
        maxBytes: CHAT_MAX_FILE_BYTES,
        url,
      });

      if (Result.isError(dataUrlResult)) {
        return Result.err(
          new HandlerError({
            status: 400,
            message: "Invalid chat attachment data URL",
            cause: dataUrlResult.error,
          }),
        );
      }

      if (
        !isChatFileMimeType(
          chatUploadMimeType({
            fileName: getChatAttachmentFilename(part),
            mimeType,
          }),
        )
      ) {
        return Result.err(
          new HandlerError({
            status: 400,
            message: "Unsupported chat attachment type",
          }),
        );
      }

      continue;
    }

    if (isChatFilePart(part)) {
      const fileIdResult = getUserFileIdFromPart(part);

      if (Result.isError(fileIdResult)) {
        return Result.err(fileIdResult.error);
      }

      if (!isChatFileMimeType(mimeType)) {
        return Result.err(
          new HandlerError({
            status: 400,
            message: "Unsupported chat attachment type",
          }),
        );
      }

      storedFileRefs.push({
        id: fileIdResult.value,
        mediaType: mimeType,
      });
      continue;
    }

    return Result.err(
      new HandlerError({
        status: 400,
        message:
          "Chat attachments must use base64 data URLs or stella user-file URLs",
      }),
    );
  }

  return Result.ok(storedFileRefs);
};

export const validateStoredFileRefs = ({
  files,
  refs,
  threadId,
}: {
  files: StoredChatFile[];
  refs: StoredFileRef[];
  threadId: SafeId<"chatThread">;
}): Result<void, HandlerError<400 | 403 | 404>> => {
  const userFilesById = new Map(files.map((file) => [file.id, file]));

  for (const { id, mediaType } of refs) {
    const file = userFilesById.get(id);

    if (!file) {
      return Result.err(
        new HandlerError({
          status: 404,
          message: "Chat attachment file not found",
        }),
      );
    }

    if (file.mimeType !== mediaType) {
      return Result.err(
        new HandlerError({
          status: 400,
          message: "Chat attachment MIME type does not match stored file",
        }),
      );
    }

    if (file.threadId !== threadId) {
      return Result.err(
        new HandlerError({
          status: 403,
          message: "Chat attachment does not belong to this thread",
        }),
      );
    }
  }

  return Result.ok();
};

const getUserFileIdFromPart = (
  part: ChatPart,
): Result<SafeId<"userFile">, HandlerError<400>> => {
  if (!isChatAttachmentPart(part)) {
    return Result.err(
      new HandlerError({
        status: 400,
        message: "Invalid user-file URL",
      }),
    );
  }

  const id = getUserFileIdFromAttachmentPart(part);
  if (id === null) {
    return Result.err(
      new HandlerError({
        status: 400,
        message: "Invalid user-file URL",
      }),
    );
  }

  return Result.ok(id);
};

const isChatFilePart = (part: ChatPart): boolean =>
  isChatAttachmentPart(part) && isUserFileUrl(getChatAttachmentUrl(part));
