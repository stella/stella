import { useRef, useState } from "react";

import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import {
  ASK_USER_SELECTION,
  type AskUserOutput,
  type AskUserQuestion,
  askUserSelectionOf,
} from "@stll/api-contract/chat-ask-user";
import {
  answersInOwnWords,
  askUserAnswerOf,
  type AskUserDraft,
  askUserDraftOf,
  askUserOptionsOf,
  askUserOutputOf,
  pickAskUserOption,
  unsentAskUserWords,
} from "@stll/api-contract/chat-ask-user-draft";
import { Checkbox } from "@stll/ui/checkbox";
import { useExternalSyncEffect, useMountEffect } from "@stll/ui/effects";
import { Label } from "@stll/ui/label";
import { ScrollArea } from "@stll/ui/scroll-area";
import { ChoiceCard, ChoiceGroup } from "@stll/ui/setup-choice";
import { SetupHeading } from "@stll/ui/setup-frame";
import { SetupFooter } from "@stll/ui/setup-screen";
import { StepProgress } from "@stll/ui/step-progress";
import { Textarea } from "@stll/ui/textarea";

import { useKeepUnsentWords } from "@/components/chat/use-keep-unsent-words";
import type { ChatAnswerDelivery } from "@/features/chat/chat-question-answers";
import { askUserCardDrafts } from "@/features/chat/chat-question-drafts";
import { detached } from "@/lib/detached";
import { notifyUserProblem } from "@/lib/errors/user-toast";

type QuestionProps = {
  question: AskUserQuestion;
  draft: AskUserDraft;
  change: (next: AskUserDraft) => void;
  busy: boolean;
};
const QuestionChoices = ({ question, draft, change, busy }: QuestionProps) => {
  const t = useTranslations("knowledge.agentSkills.create.interview");
  const options = askUserOptionsOf(question);
  const own = answersInOwnWords(question, draft);
  const pick = (value: string) =>
    change({
      ...pickAskUserOption(
        question,
        own ? { ...draft, picked: [] } : draft,
        value,
      ),
      ownWords: false,
    });
  const words = (
    <Textarea
      aria-label={t("own")}
      disabled={busy}
      rows={3}
      value={draft.text}
      onChange={(event) => change({ ...draft, text: event.target.value })}
    />
  );
  if (!options.length) {
    return words;
  }
  if (askUserSelectionOf(question) === ASK_USER_SELECTION.multiple) {
    return (
      <div className="flex flex-col gap-4">
        {options.map((option) => (
          <Label key={option}>
            <Checkbox
              checked={!own && draft.picked.includes(option)}
              disabled={busy}
              onCheckedChange={() => pick(option)}
            />
            {option}
          </Label>
        ))}
        <Label>
          <Checkbox
            checked={own}
            disabled={busy}
            onCheckedChange={() => change({ ...draft, ownWords: !own })}
          />
          {t("own")}
        </Label>
        {own && words}
      </div>
    );
  }
  return (
    <ChoiceGroup label={question.question}>
      {options.map((option) => {
        const split = option.indexOf("\n");
        return (
          <ChoiceCard
            key={option}
            title={split > 0 ? option.slice(0, split) : option}
            description={split > 0 ? option.slice(split + 1) : ""}
            value={option}
            checked={!own && draft.picked.includes(option)}
            disabled={busy}
            onChoose={() => pick(option)}
          />
        );
      })}
      <ChoiceCard
        title={t("own")}
        description={t("ownHint")}
        value="own"
        checked={own}
        disabled={busy}
        onChoose={() => change({ ...draft, ownWords: true })}
        details={words}
      />
    </ChoiceGroup>
  );
};

const QuestionHeading = ({ question }: { question: AskUserQuestion }) => {
  const heading = useRef<HTMLDivElement>(null);
  useMountEffect(() => {
    heading.current?.focus();
  });
  return (
    <div ref={heading} tabIndex={-1}>
      <SetupHeading title={question.question} reason={question.reason} />
    </div>
  );
};

export const SkillQuestions = ({
  toolCallId,
  questions,
  step,
  back,
  submit,
  keep,
}: {
  toolCallId: string;
  questions: readonly AskUserQuestion[];
  step: 0 | 1;
  back: (picks: Record<number, AskUserDraft>) => void;
  submit: (output: AskUserOutput) => Promise<ChatAnswerDelivery>;
  keep: (words: string) => void;
}) => {
  const t = useTranslations();
  const labels = useTranslations("knowledge.agentSkills.create.interview");
  const [index, show] = useState(0);
  const [drafts, setDrafts] = useState<Record<number, AskUserDraft>>({});
  useExternalSyncEffect(
    () => askUserCardDrafts.share(toolCallId, drafts),
    [drafts, toolCallId],
  );
  const [attempted, setAttempted] = useState(false);
  const [busy, setBusy] = useState(false);

  const question = questions[index] ?? panic("A build needs a question");
  const draft = askUserDraftOf(drafts, index);
  const { markSent } = useKeepUnsentWords({
    open: true,
    words: unsentAskUserWords(questions, drafts, {}),
    onKeep: keep,
  });
  const change = (next: AskUserDraft) => {
    setAttempted(false);

    setDrafts({ ...drafts, [index]: next });
  };
  const send = async (output: AskUserOutput) => {
    const notTaken = markSent();
    setBusy(true);
    const delivery = await Result.tryPromise(() => submit(output));
    if (delivery.isErr() || delivery.value !== "sent") {
      notTaken();
      setBusy(false);
      notifyUserProblem("expected", t("chat.sendError"));
    }
  };
  const next = () => {
    if (busy) {
      return;
    }
    if (!askUserAnswerOf(question, draft)) {
      setAttempted(true);
      return;
    }
    if (index + 1 < questions.length) {
      show(index + 1);
      return;
    }
    const output = askUserOutputOf(questions, drafts, "");
    if (output === null) {
      notifyUserProblem("expected", t("chat.sendError"));
      return;
    }
    detached(send(output), "skill-questions.send");
  };
  const previous = () => {
    if (busy) {
      return;
    }
    setAttempted(false);

    if (index === 0) {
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
      back(picks);
    } else {
      show(index - 1);
    }
  };
  const steps = [
    labels("task"),
    labels("sources"),
    labels("check"),
    labels("colleagues"),
  ];
  return (
    <ScrollArea axis="vertical" className="min-h-0 flex-1">
      <div className="mx-auto flex min-h-full w-full max-w-2xl flex-col px-6 pt-8 [--setup-foot:--spacing(6)]">
        <StepProgress
          className="mb-10"
          currentStep={step}
          label={t("knowledge.agentSkills.newSkill")}
          steps={steps.map((label) => ({ key: label, label }))}
        />
        <QuestionHeading question={question} key={index} />
        <div className="mt-8">
          <QuestionChoices
            busy={busy}
            question={question}
            draft={draft}
            change={change}
          />
          {attempted && (
            <p role="alert" className="text-destructive mt-3 text-sm">
              {answersInOwnWords(question, draft)
                ? labels("write")
                : labels("choose")}
            </p>
          )}
        </div>
        <SetupFooter
          back={busy ? undefined : { label: t("common.back"), onAct: previous }}
          primary={{ label: labels("next"), busy, onAct: next }}
        />
      </div>
    </ScrollArea>
  );
};
