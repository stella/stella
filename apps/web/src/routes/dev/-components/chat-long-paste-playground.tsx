import { useState } from "react";

import { createChatPastedTextPart } from "@stll/api-contract/chat-pasted-text";
import { useHasMounted, useMountEffect } from "@stll/ui/effects";
import { Heading } from "@stll/ui/heading";

import { OPEN_CHAT_SEND_GATE } from "@/__fixtures__/chat-send-gate";
import { createChatComposerDocument } from "@/components/chat-editor-markdown.logic";
import {
  CHAT_SEND_KEPT,
  ChatEditorProvider,
  useChatEditor,
} from "@/components/chat-editor-provider";
import { composerText } from "@/components/chat-editor-source";
import { ChatInputSurface } from "@/components/chat-input-surface";
import { ChatApprovalContext } from "@/components/chat/chat-approval-context";
import { ChatThreadMessages } from "@/components/chat/chat-thread-messages";
import { StreamdownMentionLink } from "@/components/chat/streamdown-mention-link";
import { useChatDraftStore } from "@/lib/chat-draft-store";
import { getChatThreadKey, toChatThreadId } from "@/lib/chat-thread-ref";
import type { ChatThreadRef } from "@/lib/chat-thread-ref";
import { createPlaygroundChatApproval } from "@/routes/dev/-components/playground-chat-approval";

const noop = () => undefined;

const PASTED_TEXT = [
  "Lease review: maintenance and notice provisions",
  ...Array.from(
    { length: 22 },
    (_, index) =>
      `Clause ${index + 1}: The tenant shall notify the landlord in writing of any required repair. The landlord shall acknowledge receipt and propose a reasonable completion date.`,
  ),
].join("\n");
const PROMPT = "Review the maintenance obligations in this lease.";
const DRAFT_THREADS = {
  collapsed: {
    scope: "global",
    threadId: toChatThreadId("visual-long-paste-collapsed"),
  },
  expanded: {
    scope: "global",
    threadId: toChatThreadId("visual-long-paste-expanded"),
  },
} as const satisfies Record<string, ChatThreadRef>;

const DraftComposer = ({ threadRef }: { threadRef: ChatThreadRef }) => {
  const controller = useChatEditor({ threadRef });
  return (
    <ChatInputSurface
      controller={controller}
      // The playground has no thread to choose a model for.
      models={null}
      // The playground sends nowhere, so the draft stays for the next look.
      onSubmit={() => CHAT_SEND_KEPT}
      reservedCommands={{
        hasSentMessages: false,
        hasSentOrQueuedMessages: false,
      }}
      sendGate={OPEN_CHAT_SEND_GATE}
      variant="large"
    />
  );
};

// Initialize the preview through the chip's real disclosure action, without
// adding a fixture-only state prop to the product component.
const openSentPreview = (element: HTMLElement | null) => {
  const button = element?.querySelector('button[aria-expanded="false"]');
  if (button instanceof HTMLButtonElement) {
    button.click();
  }
};

const SentMessage = ({ state }: { state: "collapsed" | "expanded" }) => {
  const [activitySession] = useState(() => ({
    reportedUnknownActivityTypes: new Set<string>(),
  }));
  return (
    <section
      data-playground-section={`chat-long-paste:sent-${state}`}
      ref={state === "expanded" ? openSentPreview : undefined}
    >
      <Heading className="mb-2" level={2} tone="muted" variant="note">
        Sent: {state} paste
      </Heading>
      <ChatApprovalContext
        value={createPlaygroundChatApproval("visual-long-paste")}
      >
        <ChatThreadMessages
          threadAnonymization={{ status: "unknown" }}
          activitySession={activitySession}
          messages={[
            {
              id: "visual-lease-message",
              role: "user",
              parts: [createChatPastedTextPart(PASTED_TEXT)],
            },
          ]}
          onAskUserSubmit={noop}
          onCreateDocumentResolve={noop}
          onOpenCreatedDocument={noop}
          streamdownComponents={{
            a: (props) => (
              <StreamdownMentionLink {...props} interactive={false} />
            ),
          }}
        />
      </ChatApprovalContext>
    </section>
  );
};

export const ChatLongPastePlayground = () => {
  // False until the seeding below has run: the mount effects all finish
  // before the render this latch causes.
  const ready = useHasMounted();
  // Seed only the bench's threads before mounting the real editors; never
  // replace a user's draft or generate attachment ids through clipboard events.
  useMountEffect(() => {
    const store = useChatDraftStore.getState();
    store.setDraft(getChatThreadKey(DRAFT_THREADS.collapsed), {
      attachments: [
        { type: "pasted_text", id: "visual-lease-paste", text: PASTED_TEXT },
      ],
      doc: createChatComposerDocument(composerText(PROMPT)),
      updatedAt: 0,
    });
    store.setDraft(getChatThreadKey(DRAFT_THREADS.expanded), {
      attachments: [],
      doc: createChatComposerDocument(
        composerText(`${PROMPT}\n${PASTED_TEXT}`),
      ),
      updatedAt: 0,
    });
    return () => {
      store.clearDraft(getChatThreadKey(DRAFT_THREADS.collapsed));
      store.clearDraft(getChatThreadKey(DRAFT_THREADS.expanded));
    };
  });

  if (!ready) {
    return null;
  }

  return (
    <ChatEditorProvider>
      <div
        className="mx-auto flex w-full max-w-3xl flex-col gap-6 p-4"
        data-playground-section="chat-long-paste"
      >
        <section data-playground-section="chat-long-paste:draft-collapsed">
          <Heading className="mb-2" level={2} tone="muted" variant="note">
            Draft: collapsed paste
          </Heading>
          <DraftComposer threadRef={DRAFT_THREADS.collapsed} />
        </section>
        <section data-playground-section="chat-long-paste:draft-expanded">
          <Heading className="mb-2" level={2} tone="muted" variant="note">
            Draft: text restored to composer
          </Heading>
          <DraftComposer threadRef={DRAFT_THREADS.expanded} />
        </section>
        <SentMessage state="collapsed" />
        <SentMessage state="expanded" />
      </div>
    </ChatEditorProvider>
  );
};
