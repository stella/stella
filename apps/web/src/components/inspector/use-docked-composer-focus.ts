import { useExternalSyncEffect } from "@stll/ui/effects";

import type { ChatEditorController } from "@/components/chat-editor-provider";
import { useInspectorCommandStore } from "@/components/inspector/inspector-command-store";
import { getLiveEditor } from "@/components/live-editor";

type DockedComposerFocusOptions = {
  controller: Pick<ChatEditorController, "editor" | "focus">;
  /** Only an empty conversation is waiting for its first words; one that has
   *  begun is there to be read. */
  conversation: "empty" | "started";
  tabId: string;
};

/**
 * Puts the caret in a docked chat's composer when the person opened or
 * selected its tab, once per request. A restored tab, or one brought to the
 * front in another window, carries no request and leaves the caret alone.
 * The composer may load long after the press: a person who has moved on by
 * then has ended the request, and keeps the caret where they put it.
 */
export const useDockedComposerFocus = ({
  controller: { editor, focus },
  conversation,
  tabId,
}: DockedComposerFocusOptions): void => {
  const sequence = useInspectorCommandStore(({ pendingComposerFocus }) =>
    pendingComposerFocus?.tabId === tabId
      ? pendingComposerFocus.sequence
      : null,
  );

  useExternalSyncEffect(() => {
    if (sequence === null) {
      return undefined;
    }
    const { clearComposerFocus } = useInspectorCommandStore.getState();
    if (conversation === "started") {
      clearComposerFocus(sequence);
      return undefined;
    }
    // The request waits for the editor of a composer that is still mounting.
    if (getLiveEditor(editor) === null) {
      return undefined;
    }
    const timer = window.setTimeout(() => {
      // Read now: the request may have ended since this was scheduled.
      const { pendingComposerFocus } = useInspectorCommandStore.getState();
      if (pendingComposerFocus?.sequence !== sequence) {
        return;
      }
      clearComposerFocus(sequence);
      focus();
    }, 0);
    return () => {
      window.clearTimeout(timer);
    };
  }, [conversation, editor, focus, sequence]);
};
