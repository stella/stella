import { useRef } from "react";

import { Result } from "better-result";

import { useExternalSyncEffect } from "@stll/ui/effects";

import { discardShare, readShare } from "@/native/share-inbox";
import type { ChatAttachment, PickedFile } from "@/state/chat-attachments";
import type { ComposerDrafts } from "@/state/composer-drafts";
import { sharedDraftText, sharedPickedFiles } from "@/state/shared-items";

/**
 * Starts a conversation's message with what another app shared, once: its
 * links and text into the draft, its files as attachments. The share's
 * folder is deleted once the files are read into the message, which holds
 * them from then on.
 */
export const useSharedDraft = ({
  receiveShare,
  readFiles,
  importFiles,
  onFailed,
  shareId,
}: {
  receiveShare: ComposerDrafts["receiveShare"];
  importFiles: ComposerDrafts["importFiles"];
  readFiles: (
    files: readonly PickedFile[],
  ) => Promise<readonly ChatAttachment[]>;
  onFailed: () => void;
  shareId: string | undefined;
}) => {
  const taken = useRef<string | undefined>(undefined);

  useExternalSyncEffect(() => {
    if (shareId === undefined || taken.current === shareId) {
      return;
    }
    taken.current = shareId;
    void importFiles(async () => {
      const share = await readShare(shareId);
      if (Result.isError(share)) {
        onFailed();
        return;
      }
      const text = sharedDraftText(share.value);
      const attachments = await readFiles(sharedPickedFiles(share.value));
      // Best effort: what is left is deleted within the hour by the next
      // share or the next share screen.
      discardShare(shareId).unwrapOr(undefined);
      receiveShare({ text, attachments });
    });
  }, [receiveShare, readFiles, importFiles, onFailed, shareId]);
};
