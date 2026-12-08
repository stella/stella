import type { MultimodalContent } from "@tanstack/ai-client";
import { Panic, Result } from "better-result";

import type { ChatPastedTextPart } from "@stll/api-contract/chat";
import { hasChatModelContent } from "@stll/api-contract/chat-message-content";
import { createChatPastedTextPart } from "@stll/api-contract/chat-pasted-text";

import type { ChatInputDraft } from "@/components/chat-editor-provider";
import type {
  ChatAttachmentPart,
  ChatPart,
} from "@/components/chat/chat-ui-tools-types";
import { ChatAttachmentReadError } from "@/features/chat/lib/chat-attachment-read-error";
import {
  chatDraftHasModelContent,
  type EmptyChatMessageError,
  emptyChatMessageError,
} from "@/features/chat/lib/chat-message-model-content";
import { getTranslator } from "@/i18n/translator";
import { toSafeId } from "@/lib/safe-id";
import type { SafeId } from "@/lib/safe-id";
import { createUuid } from "@/lib/uuid";

type ChatRequestMessage = MultimodalContent & {
  id: SafeId<"chatMessage">;
};

const IMAGE_MIME_PREFIX = "image/";

const createChatMessageId = (): SafeId<"chatMessage"> =>
  toSafeId<"chatMessage">(createUuid());

/**
 * The attachment as a data URL. A read the browser fails or aborts is
 * refused with `ChatAttachmentReadError`: either way nothing was read and
 * attaching the file again is the remedy. `readAsDataURL` loading anything but
 * a string breaks the FileReader contract, so that rejects with a `Panic`.
 */
const toDataUrl = async (
  file: Blob,
): Promise<Result<string, ChatAttachmentReadError>> =>
  await new Promise((resolve, reject) => {
    const reader = new FileReader();
    const refuse = () => {
      resolve(
        Result.err(
          new ChatAttachmentReadError({
            message: getTranslator()("chat.sendErrorAttachmentUnreadable"),
            cause: reader.error,
          }),
        ),
      );
    };
    reader.addEventListener("error", refuse);
    reader.addEventListener("abort", refuse);
    reader.addEventListener("load", () => {
      if (typeof reader.result !== "string") {
        reject(
          new Panic({
            message: "FileReader.readAsDataURL loaded a non-string result",
          }),
        );
        return;
      }

      resolve(Result.ok(reader.result));
    });
    reader.readAsDataURL(file);
  });

/**
 * A message of plain text, such as a preset prompt, refused like a draft
 * when it has nothing for the model to read.
 */
export const buildChatTextMessage = (
  text: string,
): Result<ChatRequestMessage, EmptyChatMessageError> => {
  if (!hasChatModelContent([{ type: "text", content: text }])) {
    return Result.err(emptyChatMessageError());
  }
  return Result.ok({ content: text, id: createChatMessageId() });
};

/**
 * The one way a composer draft becomes a chat request message. A draft with
 * nothing for the model to read is refused with `EmptyChatMessageError`
 * before any attachment is read, so nothing is sent and the composer keeps
 * the draft. An attachment the browser cannot read refuses the send the same
 * way, with `ChatAttachmentReadError`.
 */
export const buildChatRequestMessage = async (
  draft: ChatInputDraft,
): Promise<
  Result<ChatRequestMessage, EmptyChatMessageError | ChatAttachmentReadError>
> => {
  if (!chatDraftHasModelContent(draft)) {
    return Result.err(emptyChatMessageError());
  }
  const { files, html } = draft;
  const id = createChatMessageId();

  if (files.length === 0) {
    return Result.ok({ id, content: html });
  }

  const attachmentParts = await Result.allAsync(
    files.map(
      async (
        file,
      ): Promise<
        Result<ChatAttachmentPart | ChatPastedTextPart, ChatAttachmentReadError>
      > => {
        if (file.type === "pasted_text") {
          return Result.ok(createChatPastedTextPart(file.text));
        }
        // A stored file goes by reference; a file picked here, inline.
        const value =
          file.type === "stored_file"
            ? Result.ok(file.url)
            : await toDataUrl(
                file.file.slice(0, file.file.size, file.mimeType),
              );
        if (value.isErr()) {
          return Result.err(value.error);
        }
        const source = {
          type: "url" as const,
          value: value.value,
          mimeType: file.mimeType,
        };
        const metadata = { filename: file.filename };

        if (file.mimeType.startsWith(IMAGE_MIME_PREFIX)) {
          return Result.ok({ type: "image", source, metadata });
        }

        return Result.ok({ type: "document", source, metadata });
      },
    ),
  );
  if (attachmentParts.isErr()) {
    return Result.err(attachmentParts.error);
  }

  if (!html) {
    return Result.ok({ id, content: attachmentParts.value });
  }

  return Result.ok({
    id,
    content: [
      { type: "text", content: html } satisfies ChatPart,
      ...attachmentParts.value,
    ],
  });
};
