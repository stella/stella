import { useState } from "react";
import type { ReactNode } from "react";

import type { AISuggestionPreset } from "@stll/folio-react";
import { useExternalSyncEffect } from "@stll/ui/effects";
import { useIsMobile } from "@stll/ui/use-mobile";

import { activeLegalDocumentRef } from "@/components/ai-suggestions/active-legal-document";
import type { ActiveLegalDocument } from "@/components/ai-suggestions/active-legal-document";
import { FileViewerWithAI } from "@/components/ai-suggestions/file-viewer-with-ai";
import { FILE_CHAT_OVERLAY_ACTIVATION } from "@/components/ai-suggestions/file-viewer-with-ai-config";
import type { FileChatOverlayActivation } from "@/components/ai-suggestions/file-viewer-with-ai-config";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import {
  activeChatTabThreadId,
  legalDocumentChatTabThreadId,
  readerOverlayActivation,
} from "@/components/legal-reader/legal-reader-ai-chat.logic";
import type { LegalDocumentChatKey } from "@/features/chat/legal-document-chat-key";
import {
  adoptLegalDocumentChatThread,
  ensureLegalDocumentChatThread,
  lookupLegalDocumentChatThread,
  useLegalDocumentChatThreads,
} from "@/features/chat/legal-document-chat-threads";
import { usePublicAudience } from "@/hooks/use-public-audience";
import { useMaybeAuthenticatedUser } from "@/lib/authenticated-user-context";
import { createChatThreadId } from "@/lib/chat-thread-ref";
import type { ChatThreadId } from "@/lib/chat-thread-ref";

type LegalReaderAIChatProps = {
  /** The owning surface's readiness, independent of inherited authentication. */
  aiMode: "enabled" | "gated" | "pending";
  /** The document on screen, in the terms the chat carries it by. */
  activeLegal: ActiveLegalDocument;
  /** The reader's own text, which the composer floats over. */
  children: ReactNode;
  className?: string | undefined;
  /**
   * Questions the reader offers as chips over the empty composer, each sent
   * as it is: the starting points the surface would otherwise draw itself.
   */
  presets?: AISuggestionPreset[] | undefined;
};

/**
 * The chat bar the file viewers float over a PDF or a DOCX, over a legal
 * reader. The composer is bound to the document in front of the reader, so a
 * question typed here carries the decision — or the consolidation — the way
 * one typed over a PDF carries the PDF.
 *
 * A visitor gets the same bar in the same place, without a runtime behind it:
 * the account is asked for when they press it, not by taking the composer
 * away.
 *
 * A member whose session or chat is still loading gets the bar's placeholder:
 * they have the account, so nothing asks for one.
 *
 * Every mode renders the one viewer, so the text keeps its place in the tree
 * when a member's chat arrives after it: the mode changes the bar, never the
 * document under it.
 */
export const LegalReaderAIChat = ({
  activeLegal,
  aiMode,
  children,
  className,
  presets,
}: LegalReaderAIChatProps) => {
  const user = useMaybeAuthenticatedUser();
  const audience = usePublicAudience();
  const { key: documentKey } = activeLegalDocumentRef(activeLegal);
  const binding = useReaderChatBinding({
    bound: aiMode === "enabled" && user !== null,
    documentKey,
  });
  const loading =
    aiMode === "pending" ||
    (aiMode === "enabled" &&
      user === null &&
      audience.type === "member-loading");

  return (
    <FileViewerWithAI
      activeLegal={activeLegal}
      className={className}
      presets={presets}
      {...(loading
        ? { overlayActivation: FILE_CHAT_OVERLAY_ACTIVATION.pending }
        : binding)}
    >
      {children}
    </FileViewerWithAI>
  );
};

type ReaderChatBinding =
  | {
      chatThreadId: ChatThreadId;
      onChatThreadIdChange: (threadId: ChatThreadId) => void;
      overlayActivation: FileChatOverlayActivation;
    }
  | { overlayActivation: typeof FILE_CHAT_OVERLAY_ACTIVATION.gated };

/**
 * The reader's half of "one conversation per document": the composer reads its
 * thread from the owner rather than from state of its own, so the inspector's
 * chat tab about the same document is the same conversation, and closing and
 * reopening either surface continues it instead of starting over.
 */
export const useReaderChatBinding = ({
  bound,
  documentKey,
}: {
  bound: boolean;
  documentKey: LegalDocumentChatKey;
}): ReaderChatBinding => {
  const tabThreadId = useInspectorTabsStore((state) =>
    legalDocumentChatTabThreadId({ documentKey, tabs: state.tabs }),
  );
  // Named during the render that binds the composer rather than in an effect,
  // so the composer is bound from its first paint. A conversation the owner
  // already knows wins, and a tab restored from a previous session hands its
  // thread back before a fresh one is minted. A different document is a
  // different conversation, so it gets a seed of its own.
  const boundKey = bound ? documentKey : null;
  const [prevBoundKey, setPrevBoundKey] = useState<LegalDocumentChatKey | null>(
    null,
  );
  const [seed, setSeed] = useState<{
    documentKey: LegalDocumentChatKey;
    threadId: ChatThreadId;
  } | null>(null);
  let seededThreadId = seed?.documentKey === documentKey ? seed.threadId : null;
  if (prevBoundKey !== boundKey) {
    setPrevBoundKey(boundKey);
    if (boundKey !== null && seededThreadId === null) {
      const known = lookupLegalDocumentChatThread(boundKey);
      seededThreadId =
        known.status === "thread"
          ? known.threadId
          : (tabThreadId ?? createChatThreadId());
      setSeed({ documentKey: boundKey, threadId: seededThreadId });
    }
  }
  // Telling the owner writes to a store other components read, which a render
  // may not do, so it waits for the commit. First writer wins: two readers on
  // one document that named different threads both end up on the owner's.
  useExternalSyncEffect(() => {
    if (bound && seededThreadId !== null) {
      ensureLegalDocumentChatThread({
        adoptThreadId: seededThreadId,
        documentKey,
      });
    }
  }, [bound, documentKey, seededThreadId]);
  // The owner stays the live source: a new chat started from either surface
  // moves both.
  const ownerThreadId = useLegalDocumentChatThreads(
    (state) => state.threadIdByDocumentKey[documentKey],
  );
  const dockedChatThreadId = useInspectorTabsStore((state) =>
    activeChatTabThreadId({ activeId: state.activeId, tabs: state.tabs }),
  );
  const inspectorMinimized = useInspectorTabsStore((state) => state.minimized);
  // The dock is `hidden md:block`, so below `md` there is no tab on screen to
  // read the conversation in, whatever the store calls active.
  const inspectorDocked = !useIsMobile();

  if (!bound || seededThreadId === null) {
    return { overlayActivation: FILE_CHAT_OVERLAY_ACTIVATION.gated };
  }
  const chatThreadId = ownerThreadId ?? seededThreadId;
  return {
    chatThreadId,
    onChatThreadIdChange: (threadId) => {
      adoptLegalDocumentChatThread({ documentKey, threadId });
    },
    overlayActivation: readerOverlayActivation({
      overlayThreadId: chatThreadId,
      tabOpen: inspectorDocked && !inspectorMinimized,
      tabThreadId: dockedChatThreadId,
    }),
  };
};
