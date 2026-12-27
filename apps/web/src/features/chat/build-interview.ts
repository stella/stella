import { create } from "zustand";

import type { AskUserOutput } from "@stll/api-contract/chat-ask-user";
import { useExternalSyncEffect, useKeyedState } from "@stll/ui/effects";

import type { OpenChatQuestion } from "@/components/chat/chat-ui-tools";
import type { ChatAnswerDelivery } from "@/features/chat/chat-question-answers";
import type { HeldChatRuntime } from "@/features/chat/chat-runtime-registry";
import type { ChatThreadId } from "@/lib/chat-thread-ref";

type Builder = {
  threadId: ChatThreadId;
  organizationId: string;
  userId: string;
};
export type BuildInterview = {
  chat: HeldChatRuntime;
  question: Extract<OpenChatQuestion, { type: "ask-user" }>;
  submit: (
    toolCallId: string,
    output: AskUserOutput,
  ) => Promise<ChatAnswerDelivery>;
};

// The inspector and page are siblings. Only the matching mounted builder
// can take its chat's question, and only while that card is waiting.
type Receiver = Builder & { show: (interview: BuildInterview) => void };
const useReceiver = create<{ receiverSlot: Receiver | null }>(() => ({
  receiverSlot: null,
}));

export const useOfferBuildQuestion = ({
  threadId,
  userId,
  organizationId,
  chat,
  question,
  submit,
}: Builder &
  Pick<BuildInterview, "chat" | "submit"> & {
    question: OpenChatQuestion | null;
  }) => {
  const receiver = useReceiver((state) =>
    state.receiverSlot?.threadId === threadId ? state.receiverSlot : null,
  );
  useExternalSyncEffect(() => {
    if (
      receiver?.userId === userId &&
      receiver.organizationId === organizationId &&
      question?.type === "ask-user"
    ) {
      receiver.show({ chat, question, submit });
    }
  }, [receiver, userId, organizationId, chat, question, submit]);
};

export const useBuildInterview = (
  { threadId, userId, organizationId }: Builder,
  enabled: boolean,
) => {
  const scope = JSON.stringify([organizationId, userId, threadId]);
  const [interview, setInterview] = useKeyedState<BuildInterview | null>(
    scope,
    null,
  );
  const [dismissed, setDismissed] = useKeyedState<string | null>(scope, null);
  useExternalSyncEffect(() => {
    if (!enabled || interview !== null) {
      return;
    }
    const receiverSlot: Receiver = {
      threadId,
      userId,
      organizationId,
      show: (next) => {
        if (next.question.toolCallId !== dismissed) {
          setInterview(next);
        }
      },
    };
    useReceiver.setState({ receiverSlot });
    return () => {
      if (useReceiver.getState().receiverSlot === receiverSlot) {
        useReceiver.setState({ receiverSlot: null });
      }
    };
  }, [
    threadId,
    userId,
    organizationId,
    enabled,
    interview,
    dismissed,
    setInterview,
  ]);
  return {
    interview,
    close: () => {
      setDismissed(interview?.question.toolCallId ?? null);
      setInterview(null);
    },
  };
};
