import { create } from "zustand";

import type { AskUserOutput } from "@stll/api-contract/chat-ask-user";
import type { AskUserDraft } from "@stll/api-contract/chat-ask-user-draft";
import { useExternalSyncEffect, useKeyedState } from "@stll/ui/effects";

import type { OpenChatQuestion } from "@/components/chat/chat-ui-tools";
import type { ChatAnswerDelivery } from "@/features/chat/chat-question-answers";
import {
  createQuestionPicks,
  type QuestionPicks,
} from "@/features/chat/chat-question-drafts";
import type { useChatThreadRuntime } from "@/features/chat/hooks/use-chat-thread-runtime";
import type { ChatThreadId } from "@/lib/chat-thread-ref";

type Builder = {
  threadId: ChatThreadId;
  organizationId: string;
  userId: string;
};
export type BuildInterview = {
  surface: Omit<Parameters<typeof useChatThreadRuntime>[0], "data">;
  question: Extract<OpenChatQuestion, { type: "ask-user" }>;
  submit: (
    toolCallId: string,
    output: AskUserOutput,
  ) => Promise<ChatAnswerDelivery>;
};

// The inspector and page are siblings. Only the matching mounted builder
// can take its chat's question, and only while that card is waiting.
type Receiver = Builder & { show: (interview: BuildInterview) => void };
type Picks = Record<number, AskUserDraft>;
type Returned = Builder & { toolCallId: string; picks: QuestionPicks };
const useReceiver = create<{
  receiverSlot: Receiver | null;
  returned: Returned | null;
}>(() => ({
  returned: null,
  receiverSlot: null,
}));

export const useOfferBuildQuestion = ({
  threadId,
  userId,
  organizationId,
  surface,
  question,
  submit,
}: Builder &
  Pick<BuildInterview, "surface" | "submit"> & {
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
      receiver.show({ surface, question, submit });
    }
  }, [receiver, userId, organizationId, surface, question, submit]);
  const returned = useReceiver((state) => state.returned);
  return returned?.threadId === threadId &&
    returned.organizationId === organizationId &&
    returned.userId === userId &&
    question?.type === "ask-user" &&
    question.toolCallId === returned.toolCallId
    ? returned
    : null;
};

export const useBuildInterview = (
  { threadId, userId, organizationId }: Builder,
  enabled: boolean,
) => {
  const scope = JSON.stringify([organizationId, userId, threadId]);
  useExternalSyncEffect(
    () => () => {
      useReceiver.setState((state) =>
        state.returned?.threadId === threadId ? { returned: null } : state,
      );
    },
    [scope, threadId],
  );
  const [interview, setInterview] = useKeyedState<BuildInterview | null>(
    scope,
    null,
  );
  const [dismissed, setDismissed] = useKeyedState<string | null>(scope, null);
  useExternalSyncEffect(() => {
    if (!enabled || interview !== null) {
      return undefined;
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
    close: (picks?: Picks) => {
      useReceiver.setState({
        returned:
          interview && picks
            ? {
                organizationId,
                userId,
                threadId,
                toolCallId: interview.question.toolCallId,
                picks: createQuestionPicks(picks),
              }
            : null,
      });
      setDismissed(interview?.question.toolCallId ?? null);
      setInterview(null);
    },
  };
};
