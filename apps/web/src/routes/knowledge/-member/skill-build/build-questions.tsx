import { useExternalSyncEffect, useMountEffect } from "@stll/ui/effects";

import { useChatEditorManager } from "@/components/chat-editor-provider";
import {
  openSendWaitOf,
  projectCanonicalChatUIMessages,
  questionAnsweredBySend,
} from "@/components/chat/chat-ui-tools";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import { useDeclineInspectorPane } from "@/components/inspector/route-inspector-entry";
import type { BuildInterview } from "@/features/chat/build-interview";
import { useHeldChatSnapshot } from "@/features/chat/chat-runtime-registry";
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
  close: () => void;
}) => {
  useDeclineInspectorPane();
  const { chat, question, submit } = interview;
  const { appendParagraphToThread } = useChatEditorManager();
  const snapshot = useHeldChatSnapshot(chat);
  const wait = openSendWaitOf({
    actsOnTurnOf: () => true,
    localRunQuestion: snapshot.localRunQuestion,
    messages: projectCanonicalChatUIMessages(snapshot.messages),
  });
  const current = questionAnsweredBySend(wait, snapshot.turnSteering);
  const status = snapshot.questionAnswers.get(question.toolCallId)?.status;
  const pending =
    current?.type === "ask-user" &&
    current.toolCallId === question.toolCallId &&
    status !== "sent" &&
    status !== "closed";
  useMountEffect(() => {
    useInspectorTabsStore.getState().setMinimized(true);
  });
  useExternalSyncEffect(() => {
    if (!pending) {
      close();
    }
  }, [close, pending]);
  if (!pending) {
    return null;
  }
  return (
    <SkillQuestions
      questions={question.questions}
      step={step}
      back={close}
      submit={(output) => submit(question.toolCallId, output)}
      keep={(words) =>
        appendParagraphToThread({ scope: "global", threadId }, words)
      }
    />
  );
};
