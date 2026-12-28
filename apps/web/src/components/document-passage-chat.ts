import { useTranslations } from "use-intl";

import { activeLegalDocumentRef } from "@/components/ai-suggestions/active-legal-document";
import type { ActiveLegalDocument } from "@/components/ai-suggestions/active-legal-document";
import { useOptionalChatEditorManager } from "@/components/chat-editor-provider";
import { INSPECTOR_FOCUS_INTENT } from "@/components/inspector/inspector-store-types";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import { openPublicLawChat } from "@/components/public-law-ask";
import { ensureLegalDocumentChatThread } from "@/features/chat/legal-document-chat-threads";
import { queueChatSend } from "@/features/chat/queued-chat-sends";
import type { ChatThreadRef } from "@/lib/chat-thread-ref";

/** A passage as a question names it. */
type CitedPassage = {
  /** The passage's own citation, or the document's name where it has none. */
  citation: string;
  quote: string;
};

/**
 * The words every selection bar puts to the chat: a question left open for
 * the reader to finish, and the request to explain, sent as it is.
 */
export const usePassagePrompts = () => {
  const t = useTranslations();
  return {
    ask: (passage: CitedPassage): string =>
      t("legalReader.annotations.askPassagePrompt", passage),
    explain: (passage: CitedPassage): string =>
      t("legalReader.annotations.explainPassagePrompt", passage),
  };
};

/** Prose as the composer spells it; the DOM escapes it as text. */
const proseHtml = (prose: string): string =>
  prose
    .split("\n\n")
    .map((text) => {
      const paragraph = document.createElement("p");
      paragraph.textContent = text;
      return paragraph.outerHTML;
    })
    .join("");

type DocumentPassage = {
  document: ActiveLegalDocument;
  /** Names the chat's tab where the passage opens one. */
  label: string;
  prompt: string;
};

const documentThreadRef = (document: ActiveLegalDocument): ChatThreadRef => ({
  scope: "global",
  threadId: ensureLegalDocumentChatThread({
    documentKey: activeLegalDocumentRef(document).key,
  }),
});

/**
 * Hands a passage to the one conversation its document has: in the composer
 * floating over the document where that is on screen, beside the text being
 * read, and in the inspector's chat otherwise.
 */
export const useDocumentPassageChat = () => {
  const manager = useOptionalChatEditorManager();

  return {
    /** The passage lands in the composer; the reader types the question. */
    ask: ({
      chipLabel,
      document,
      label,
      prompt,
    }: DocumentPassage & { chipLabel: string }): void => {
      const threadRef = documentThreadRef(document);
      if (manager?.hasLiveComposer(threadRef) !== true) {
        openPublicLawChat({ document, label, prompt });
        return;
      }
      manager.insertPastedTextIntoThread(threadRef, {
        label: chipLabel,
        source: "paste",
        text: prompt.trim(),
      });
      manager.focusThread(threadRef);
    },
    /**
     * The prompt is sent at once. The composer on screen sends it itself
     * (`useQueuedChatSend`), past its own AI check, and so does the tab
     * opened where there is none.
     */
    send: ({ document, label, prompt }: DocumentPassage): void => {
      const threadRef = documentThreadRef(document);
      queueChatSend(threadRef, proseHtml(prompt));
      if (manager?.hasLiveComposer(threadRef) === true) {
        return;
      }
      useInspectorTabsStore.getState().openChat({
        activeLegalKey: activeLegalDocumentRef(document).key,
        id: threadRef.threadId,
        label,
        focus: INSPECTOR_FOCUS_INTENT.claim,
      });
    },
  };
};
