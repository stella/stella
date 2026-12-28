import { useRef } from "react";

import { useSuspenseQuery } from "@tanstack/react-query";

import {
  answersInOwnWords,
  type AskUserDraft,
  askUserDraftOf,
} from "@stll/api-contract/chat-ask-user-draft";
import {
  useExternalSyncEffect,
  useLatestCallback,
  useMountEffect,
} from "@stll/ui/effects";

import { useChatEditorManager } from "@/components/chat-editor-provider";
import {
  openSendWaitOf,
  projectCanonicalChatUIMessages,
  questionAnsweredBySend,
} from "@/components/chat/chat-ui-tools";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import { useDeclineInspectorPane } from "@/components/inspector/route-inspector-entry";
import type { BuildInterview } from "@/features/chat/build-interview";
import { isAnswerOnItsWay } from "@/features/chat/chat-question-answers";
import { askUserCardDrafts } from "@/features/chat/chat-question-drafts";
import { useHeldChatSnapshot } from "@/features/chat/chat-runtime-registry";
import { useChatThreadRuntime } from "@/features/chat/hooks/use-chat-thread-runtime";
import { chatThreadOptions } from "@/features/chat/queries";
import type { ChatThreadId } from "@/lib/chat-thread-ref";
import { SkillQuestions } from "@/routes/knowledge/-member/skill-build/skill-questions";

// New skill opens only the member's own build chat. Like the inspector,
// this surface reads the live turn, including an answer given elsewhere.
export const BuildQuestions = ({
  interview,
  threadId,
  step,
  close,
}: {
  interview: BuildInterview;
  threadId: ChatThreadId;
  step: 0 | 1;
  close: (picks?: Record<number, AskUserDraft>) => void;
}) => {
  useDeclineInspectorPane();
  const { surface, question, submit } = interview;
  const { appendParagraphToThread } = useChatEditorManager();
  // Minimizing the pane unmounts its reader. Keep observing the very same
  // thread so a fresher read can replace the question while it is open.
  const { data } = useSuspenseQuery(chatThreadOptions(surface));
  const chat = useChatThreadRuntime({ ...surface, data });
  const snapshot = useHeldChatSnapshot(chat);
  const wait = openSendWaitOf({
    actsOnTurnOf: () => true,
    localRunQuestion: snapshot.localRunQuestion,
    messages: projectCanonicalChatUIMessages(snapshot.messages),
  });
  const current = questionAnsweredBySend(wait, snapshot.turnSteering);
  const answer = snapshot.questionAnswers.get(question.toolCallId);
  // Optimistic tool results remove the wait before the server accepts it.
  // Keep the choices mounted until delivery settles, including a refusal.
  const pending =
    isAnswerOnItsWay(answer) ||
    (current?.type === "ask-user" &&
      current.toolCallId === question.toolCallId &&
      answer === undefined);
  const closing = useRef(false);
  const returnToChat = useLatestCallback(() => {
    if (closing.current || !pending) {
      return;
    }
    closing.current = true;
    const { questions, toolCallId } = question;
    const drafts = askUserCardDrafts.read(toolCallId) ?? {};
    // Unsent words go to the composer on unmount. Hand only visible
    // picks back to the card, so the composer can submit them together.
    const picks = Object.fromEntries(
      questions.flatMap((item, position) => {
        const entry = askUserDraftOf(drafts, position);
        if (!answersInOwnWords(item, entry) && entry.picked.length > 0) {
          return [[position, { ...entry, text: "" }] as const];
        }
        return [];
      }),
    );
    close(picks);
  });
  useMountEffect(() => {
    useInspectorTabsStore.getState().setMinimized(true);
    // Opening the builder from the rail is the same handoff as Back.
    return useInspectorTabsStore.subscribe((state, previous) => {
      if (
        previous.minimized &&
        !state.minimized &&
        state.activeId === threadId
      ) {
        returnToChat();
      }
    });
  });
  useExternalSyncEffect(() => {
    if (!pending && !closing.current) {
      closing.current = true;
      close();
    }
  }, [close, pending]);
  if (!pending) {
    return null;
  }
  return (
    <SkillQuestions
      toolCallId={question.toolCallId}
      questions={question.questions}
      step={step}
      back={returnToChat}
      submit={async (output) => await submit(question.toolCallId, output)}
      keep={(words) =>
        appendParagraphToThread({ scope: "global", threadId }, words)
      }
    />
  );
};
