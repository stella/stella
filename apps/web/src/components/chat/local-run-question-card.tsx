import type { ComponentProps } from "react";
import { useId, useState } from "react";

import { panic } from "better-result";
import { useTranslations } from "use-intl";

import {
  answersInOwnWords,
  canSubmitLocalRunAnswers,
  EMPTY_LOCAL_RUN_QUESTION_DRAFT,
  type LocalRunAnsweredQuestion,
  localRunAnswersOf,
  localRunOptionLayout,
  localRunPickedOptionsOf,
  type LocalRunQuestionDraft,
  type LocalRunQuestionPause,
  toggleLocalRunOption,
  unsentOwnWords,
} from "@stll/api-contract/chat-local-run-question";
import type { ChatLocalRunQuestion } from "@stll/api-contract/chat-run-target";
import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
import { useExternalSyncEffect } from "@stll/ui/effects";
import { Form } from "@stll/ui/form";
import { CheckIcon, HelpCircleIcon, PencilIcon } from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { Loader } from "@stll/ui/loader";
import { Step, Steps } from "@stll/ui/steps";
import { contentDir } from "@stll/ui/use-content-dir";
import { cn } from "@stll/ui/utils";

import { useChatEditorManager } from "@/components/chat-editor-provider";
import { useKeepUnsentWords } from "@/components/chat/use-keep-unsent-words";
import { SecretInput } from "@/components/secret-input";
import type {
  ChatAnswerDelivery,
  ChatQuestionAnswer,
} from "@/features/chat/chat-question-answers";
import { localRunCardPicks } from "@/features/chat/chat-question-drafts";
import type { ChatThreadRef } from "@/features/chat/chat-thread-ref-types";
import { awaitsReader } from "@/hooks/chat-question-focus";
import {
  useFormattingLocale,
  useStepsMarkerStyle,
} from "@/i18n/formatting-context";
import { detached } from "@/lib/detached";

type LocalRunQuestionCardProps = {
  pause: LocalRunQuestionPause;
  /** Where the member's answer is; see `ChatRuntimeSnapshot`. */
  answer: ChatQuestionAnswer | undefined;
  /** Answer the pause, or dismiss it with `null`; see `answerLocalRunQuestion`. */
  onAnswer: (
    interruptId: string,
    answers: Record<string, string[]> | null,
  ) => Promise<ChatAnswerDelivery>;
  /** See `ChatLocalRunQuestionContextValue`. */
  threadRef: ChatThreadRef;
};

/**
 * A blocking question a coding agent on the member's computer asked, shown
 * like the cloud ask-user card: each question with its options, the member's
 * own words where the agent takes them, and a secret's answer masked and
 * never shown back. Submit resumes the paused turn with the answers; Dismiss
 * resumes it cancelled, which stops the agent's turn.
 */
export const LocalRunQuestionCard = ({
  pause,
  answer,
  onAnswer,
  threadRef,
}: LocalRunQuestionCardProps) => {
  const t = useTranslations();
  const formattingLocale = useFormattingLocale();
  const markerStyle = useStepsMarkerStyle();
  const [drafts, setDrafts] = useState<Record<string, LocalRunQuestionDraft>>(
    {},
  );
  const cardId = useId();
  const { questions } = pause;
  const isDone = answer !== undefined;
  const canSubmit = !isDone && canSubmitLocalRunAnswers(questions, drafts);

  const draftOf = (question: ChatLocalRunQuestion): LocalRunQuestionDraft =>
    Object.hasOwn(drafts, question.id)
      ? (drafts[question.id] ?? EMPTY_LOCAL_RUN_QUESTION_DRAFT)
      : EMPTY_LOCAL_RUN_QUESTION_DRAFT;
  const updateDraft = (
    question: ChatLocalRunQuestion,
    next: (draft: LocalRunQuestionDraft) => LocalRunQuestionDraft,
  ) => {
    setDrafts((current) => ({
      ...current,
      [question.id]: next(
        Object.hasOwn(current, question.id)
          ? (current[question.id] ?? EMPTY_LOCAL_RUN_QUESTION_DRAFT)
          : EMPTY_LOCAL_RUN_QUESTION_DRAFT,
      ),
    }));
  };

  // Words typed into the card and not sent (the turn stopped, a new
  // message replaced it, it was answered elsewhere) go to the composer, so
  // they are not lost; a secret's never do.
  // Through the live composer when one is on screen, so the member's latest
  // typing there, not yet in the stored draft, stays.
  const { appendParagraphToThread } = useChatEditorManager();
  const { markSent } = useKeepUnsentWords({
    open: true,
    words: unsentOwnWords(questions, drafts),
    onKeep: (words) => appendParagraphToThread(threadRef, words),
  });

  // A message that answers the question takes the options picked here too.
  useExternalSyncEffect(
    () =>
      localRunCardPicks.share(
        pause.interruptId,
        localRunPickedOptionsOf(questions, drafts),
      ),
    [drafts, pause.interruptId, questions],
  );

  const send = (answers: Record<string, string[]> | null) => {
    const notTaken = markSent();
    detached(
      (async () => {
        if ((await onAnswer(pause.interruptId, answers)) !== "sent") {
          notTaken();
        }
      })(),
      "local-run-question-card.answer",
    );
  };

  const handleSubmit: NonNullable<ComponentProps<"form">["onSubmit"]> = (
    event,
  ) => {
    event.preventDefault();
    if (!canSubmit) {
      return;
    }
    send(localRunAnswersOf(questions, drafts));
  };

  return (
    <div
      {...awaitsReader(
        isDone
          ? null
          : {
              id: pause.interruptId,
              label: [
                t("chat.tool.ask-user"),
                ...questions.map(({ prompt }) => prompt),
              ].join(" "),
            },
        cn(
          "my-1 rounded-lg border text-sm",
          isDone
            ? "bg-muted-subtle border-transparent"
            : "border-border bg-muted-subtle",
        ),
      )}
      data-local-run-question={pause.interruptId}
    >
      <div className="flex items-center gap-2 px-3 py-2">
        <HelpCircleIcon className="text-muted-foreground size-4 shrink-0" />
        <span className="font-medium">{t("chat.tool.ask-user")}</span>
        {/* The agent continues, or stops, on the member's computer. */}
        {isDone && answer.status !== "closed" && (
          <Loader
            className="ms-auto size-3.5 shrink-0"
            label={t("common.loading")}
            size="sm"
          />
        )}
      </div>

      <Form onSubmit={handleSubmit}>
        {/* One child: the card's sections are divided by their own borders,
            so the form's gap between children would open a seam. */}
        <div>
          <div className="border-border-subtle border-t px-3 py-3">
            <Steps lang={formattingLocale} markerStyle={markerStyle}>
              {questions.map((question, questionIndex) => {
                const draft = draftOf(question);
                const ownWords = answersInOwnWords(question, draft);
                return (
                  <Step key={question.id}>
                    <div className="space-y-1.5">
                      {question.header !== "" && (
                        <p className="text-muted-foreground text-xs" dir="auto">
                          {question.header}
                        </p>
                      )}
                      <p className="text-xs font-medium" dir="auto">
                        {question.prompt}
                      </p>
                      {question.multiSelect &&
                        question.options.length > 0 &&
                        !ownWords && (
                          <p className="text-muted-foreground text-xs">
                            {t("chat.localRunQuestion.chooseSeveral")}
                          </p>
                        )}

                      {isDone ? (
                        <LocalRunQuestionSentAnswer
                          answers={shownAnswerOf(question, answer)}
                          question={question}
                        />
                      ) : (
                        <>
                          {!ownWords && (
                            <div
                              className={cn(
                                "flex gap-1.5",
                                localRunOptionLayout(question) === "list"
                                  ? "flex-col items-start"
                                  : "flex-wrap",
                              )}
                            >
                              {question.options.map((option, optionIndex) => {
                                const isPicked = draft.picked.includes(
                                  option.label,
                                );
                                const descriptionId = `${cardId}-${questionIndex}-${optionIndex}`;
                                return (
                                  <div
                                    className="space-y-0.5"
                                    key={option.label}
                                  >
                                    <Button
                                      aria-describedby={
                                        option.description === ""
                                          ? undefined
                                          : descriptionId
                                      }
                                      aria-pressed={isPicked}
                                      onClick={() =>
                                        updateDraft(question, (current) =>
                                          toggleLocalRunOption(
                                            question,
                                            current,
                                            option.label,
                                          ),
                                        )
                                      }
                                      selected={isPicked}
                                      size="xs"
                                      variant="outline"
                                    >
                                      <bdi>{option.label}</bdi>
                                    </Button>
                                    {option.description !== "" && (
                                      <p
                                        className="text-muted-foreground text-xs"
                                        dir="auto"
                                        id={descriptionId}
                                      >
                                        {option.description}
                                      </p>
                                    )}
                                  </div>
                                );
                              })}
                              {question.allowsFreeText && (
                                <Button
                                  onClick={() =>
                                    updateDraft(question, (current) => ({
                                      ...current,
                                      ownWords: true,
                                    }))
                                  }
                                  size="xs"
                                  variant="outline"
                                >
                                  <PencilIcon className="size-2.5" />
                                  {t("chat.askUser.custom")}
                                </Button>
                              )}
                            </div>
                          )}
                          {ownWords && (
                            <div className="flex gap-1.5">
                              {question.secret ? (
                                <SecretInput
                                  aria-label={question.prompt}
                                  autoComplete="off"
                                  className="flex-1"
                                  onChange={(event) => {
                                    const text = event.currentTarget.value;
                                    updateDraft(question, (current) => ({
                                      ...current,
                                      text,
                                    }));
                                  }}
                                  placeholder={t(
                                    "chat.localRunQuestion.secretPlaceholder",
                                  )}
                                  size="sm"
                                  value={draft.text}
                                />
                              ) : (
                                <Input
                                  aria-label={question.prompt}
                                  className="flex-1"
                                  dir={contentDir(draft.text)}
                                  onChange={(event) => {
                                    const text = event.currentTarget.value;
                                    updateDraft(question, (current) => ({
                                      ...current,
                                      text,
                                    }));
                                  }}
                                  placeholder={t("chat.askUser.placeholder")}
                                  size="sm"
                                  type="text"
                                  value={draft.text}
                                />
                              )}
                              {question.options.length > 0 && (
                                <Button
                                  onClick={() =>
                                    updateDraft(question, (current) => ({
                                      ...current,
                                      ownWords: false,
                                    }))
                                  }
                                  size="xs"
                                  variant="muted"
                                >
                                  A/B/C
                                </Button>
                              )}
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  </Step>
                );
              })}
            </Steps>
          </div>

          {!isDone && (
            <div className="border-border-subtle border-t px-3 py-2">
              <DecisionBar
                footer
                cancel={
                  <Button onClick={() => send(null)} size="xs" variant="muted">
                    {t("chat.localRunQuestion.dismiss")}
                  </Button>
                }
                main={
                  <Button
                    disabled={!canSubmit}
                    disabledReason={t("chat.askUser.answerRequired")}
                    size="xs"
                    type="submit"
                  >
                    {t("chat.askUser.submit")}
                  </Button>
                }
              />
            </div>
          )}
        </div>
      </Form>
    </div>
  );
};

/**
 * What answered `question`, as it was sent: a message from the composer
 * answers it too, with words this card never held.
 */
const shownAnswerOf = (
  question: ChatLocalRunQuestion,
  { given, status }: ChatQuestionAnswer,
): readonly string[] | null => {
  // The answer that closed the question was given elsewhere, and is not the
  // one this page sent.
  if (status === "closed") {
    return null;
  }
  switch (given.type) {
    case "dismissal":
      return [];
    case "answers":
      return Object.hasOwn(given.answers, question.id)
        ? (given.answers[question.id] ?? null)
        : null;
    case "approval":
    case "output":
      return panic("Only answers or a dismissal answer a local run's question");
    default:
      given satisfies never;
      return panic("Unhandled given answer");
  }
};

/**
 * A question the member answered, where the agent asked it: what they picked
 * or wrote, which the call itself only holds as its result.
 */
export const LocalRunAnsweredQuestions = ({
  answered,
}: {
  answered: readonly LocalRunAnsweredQuestion[];
}) => {
  const t = useTranslations();
  const formattingLocale = useFormattingLocale();
  const markerStyle = useStepsMarkerStyle();
  return (
    <div className="bg-muted-subtle my-1 rounded-lg border border-transparent text-sm">
      <div className="flex items-center gap-2 px-3 py-2">
        <HelpCircleIcon className="text-muted-foreground size-4 shrink-0" />
        <span className="font-medium">{t("chat.tool.ask-user")}</span>
        <CheckIcon className="text-success ms-auto size-3.5 shrink-0" />
      </div>
      <div className="border-border-subtle border-t px-3 py-3">
        <Steps lang={formattingLocale} markerStyle={markerStyle}>
          {answered.map(({ answers, question }) => (
            <Step key={question.id}>
              <div className="space-y-1.5">
                <p className="text-xs font-medium" dir="auto">
                  {question.prompt}
                </p>
                <LocalRunQuestionSentAnswer
                  answers={answers}
                  question={question}
                />
              </div>
            </Step>
          ))}
        </Steps>
      </div>
    </div>
  );
};

/**
 * What answered one question; a secret's answer is never shown back. `null`
 * for a card opened after its answer went, which does not hold what it said.
 */
const LocalRunQuestionSentAnswer = ({
  question,
  answers,
}: {
  question: ChatLocalRunQuestion;
  answers: readonly string[] | null;
}) => {
  const t = useTranslations();
  if (answers === null) {
    return null;
  }
  if (answers.length === 0) {
    return (
      <p className="text-muted-foreground text-xs">
        {t("chat.askUser.noAnswer")}
      </p>
    );
  }
  if (question.secret) {
    return (
      <p className="text-muted-foreground text-xs">
        {t("chat.localRunQuestion.secretAnswer")}
      </p>
    );
  }
  return (
    <ul className="text-muted-foreground space-y-0.5 text-xs">
      {answers.map((given) => (
        <li dir="auto" key={given}>
          {given}
        </li>
      ))}
    </ul>
  );
};
