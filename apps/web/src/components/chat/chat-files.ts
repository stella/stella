import { useTranslations } from "use-intl";

import { chatFileMimeType } from "@stll/api-contract/chat-file-types";
import { CHAT_CONTEXT_FILE_MAX_BYTES } from "@stll/chat-limits";
import { useLatestCallback } from "@stll/ui/effects";
import { formatFileSize } from "@stll/ui/file-size";
import { stellaToast } from "@stll/ui/toast";

import type {
  ChatDraftAttachment,
  ChatDraftFileAttachment,
} from "@/components/chat-editor-provider";
import { useFormatter } from "@/i18n/formatting-context";
import type { TranslationKey } from "@/i18n/types";
import { createUuid } from "@/lib/uuid";

export const CHAT_FILES_PER_MESSAGE = 5;

export const CHAT_FILE_REFUSAL = {
  tooLarge: "too-large",
  tooMany: "too-many",
  unreadable: "unreadable",
} as const;

type ChatFileRefusal =
  (typeof CHAT_FILE_REFUSAL)[keyof typeof CHAT_FILE_REFUSAL];

const REFUSAL_REASON_KEY = {
  [CHAT_FILE_REFUSAL.tooLarge]: "chat.filesRefused.tooLarge",
  [CHAT_FILE_REFUSAL.tooMany]: "chat.filesRefused.tooMany",
  [CHAT_FILE_REFUSAL.unreadable]: "chat.filesRefused.unreadable",
} as const satisfies Record<ChatFileRefusal, TranslationKey>;

type TakeChatFilesOptions = {
  /** What the message already carries. */
  current: readonly ChatDraftAttachment[];
  files: Iterable<File>;
};

type TakeChatFilesResult = {
  attachments: ChatDraftFileAttachment[];
  /** One entry per file left out, so no file goes missing unsaid. */
  refusals: ChatFileRefusal[];
};

/** Which of `files` a message can take, and why it cannot take the others. */
export const takeChatFiles = ({
  current,
  files,
}: TakeChatFilesOptions): TakeChatFilesResult => {
  const attachments: ChatDraftFileAttachment[] = [];
  const refusals: ChatFileRefusal[] = [];
  const carried = current.filter((item) => item.type !== "pasted_text").length;

  for (const file of files) {
    const mimeType = chatFileMimeType(file.name, file.type);
    if (!mimeType) {
      refusals.push(CHAT_FILE_REFUSAL.unreadable);
    } else if (file.size > CHAT_CONTEXT_FILE_MAX_BYTES) {
      refusals.push(CHAT_FILE_REFUSAL.tooLarge);
    } else if (carried + attachments.length >= CHAT_FILES_PER_MESSAGE) {
      refusals.push(CHAT_FILE_REFUSAL.tooMany);
    } else {
      attachments.push({
        type: "file",
        file,
        filename: file.name,
        id: createUuid(),
        mimeType,
      });
    }
  }

  return { attachments, refusals };
};

/** Says which files a message did not take, as a stable callback. */
export const useChatFileRefusalNotice = (): ((
  refusals: readonly ChatFileRefusal[],
) => void) => {
  const t = useTranslations();
  const format = useFormatter();
  return useLatestCallback((refusals: readonly ChatFileRefusal[]) => {
    if (refusals.length === 0) {
      return;
    }
    stellaToast.warning(
      t("chat.filesRefused.title", { count: refusals.length }),
      {
        description: [...new Set(refusals)]
          .map((refusal) =>
            t(REFUSAL_REASON_KEY[refusal], {
              count: CHAT_FILES_PER_MESSAGE,
              maxSize: formatFileSize(CHAT_CONTEXT_FILE_MAX_BYTES, format),
            }),
          )
          .join(" "),
      },
    );
  });
};
