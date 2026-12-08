import { useRef, useState } from "react";
import type { ReactNode, RefObject } from "react";

import { useQuery } from "@tanstack/react-query";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import type { ReaderAnnotationVisibility } from "@stll/api-contract/legal-reader-annotations";
import type {
  ReaderAnswer,
  ReaderAnswerCitation,
} from "@stll/api-contract/reader-answers";
import { READER_ANSWER_QUESTION_MAX_LENGTH } from "@stll/api-contract/reader-answers";
import { Button } from "@stll/ui/button";
import { ComposerFrame } from "@stll/ui/composer-frame";
import { useLayoutSyncEffect } from "@stll/ui/effects";
import { useComposedRefs } from "@stll/ui/effects-refs";
import { EntityActions, EntityActionsButton } from "@stll/ui/entity-actions";
import { Form } from "@stll/ui/form";
import { ArrowUpIcon, RotateCcwIcon, Trash2Icon } from "@stll/ui/icons";
import { Skeleton } from "@stll/ui/skeleton";
import { Textarea } from "@stll/ui/textarea";
import { TruncatedText } from "@stll/ui/truncated-text";
import { contentDir } from "@stll/ui/use-content-dir";
import { cn } from "@stll/ui/utils";

import { CopyControl } from "@/components/copy-control";
import { CitationChip } from "@/components/references/citation-chip";
import { InlineDecisionCitation } from "@/components/references/inline-decision-citation";
import { inlineDecisionCitationText } from "@/components/references/inline-decision-citation.logic";
import { decisionOptions } from "@/features/case-law/queries/decisions";
import { useFormatter } from "@/i18n/formatting-context";

import { AnnotationVisibilityToggle } from "./analysis/annotation-visibility-toggle";
import type { ReaderAnswerCitationTarget } from "./reader-answer-citation.logic";
import {
  citingTextEndsWithCase,
  readerAnswerCopyText,
  ReaderAnswerMarkdown,
  readerAnswerPreviewText,
  withoutTrailingBlanks,
} from "./reader-answer-markdown";
import type { ReaderAnswerCitationProse } from "./reader-answer-markdown";

type ReaderAnswerCitationChipProps = {
  citation: ReaderAnswerCitation;
  /** The open decision's language, for the paragraph text a chip previews. */
  language: string;
  onCitation: (citation: ReaderAnswerCitation) => void;
  /** The answer's words around the marker; the chip draws `citingText`. */
  prose: ReaderAnswerCitationProse;
  target: ReaderAnswerCitationTarget;
};

/**
 * Fetches a cited decision while its chip is on screen; the workspace observes
 * the same cache entry and redraws the chip once the decision arrives.
 */
const PendingCitedDecisionChip = ({ decisionId }: { decisionId: string }) => {
  useQuery(decisionOptions(decisionId));
  return <Skeleton className="h-4 w-16 rounded-sm" />;
};

type ReaderAnswerCitationWordsFormat = {
  /** The paragraph mark around a number already in the formatting locale. */
  paragraphMark: (paragraph: string) => string;
  formatNumber: (value: number) => string;
};

/**
 * A citation's words and what its chip shows, as plain text, branch for
 * branch with `ReaderAnswerCitationChip`: a paragraph of the open decision
 * reads as its number; another decision as `InlineDecisionCitation` lays it
 * out (the court's code unless the prose names the court, the case number,
 * the paragraph); a citation the card draws nothing for keeps only its words.
 */
export const readerAnswerCitationWords = (
  target: ReaderAnswerCitationTarget,
  prose: ReaderAnswerCitationProse,
  { paragraphMark, formatNumber }: ReaderAnswerCitationWordsFormat,
): string => {
  switch (target.type) {
    case "paragraph":
      return `${prose.citingText}${target.reference.label}`;
    case "decision": {
      const decisionText = {
        decision: target.decision,
        paragraphMark:
          target.paragraphNumber === null
            ? null
            : paragraphMark(formatNumber(target.paragraphNumber)),
      };
      return citingTextEndsWithCase(
        prose.citingText,
        target.decision.caseNumber,
      )
        ? inlineDecisionCitationText({
            ...decisionText,
            citingText: withoutTrailingBlanks(prose.citingText),
            leadIn: prose.leadIn,
          })
        : `${prose.citingText}${inlineDecisionCitationText({
            ...decisionText,
            citingText: "",
            leadIn: `${prose.leadIn}${prose.citingText}`,
          })}`;
    }
    case "pending":
    case "unresolved":
      return withoutTrailingBlanks(prose.citingText);
    default:
      target satisfies never;
      return panic("Unhandled reader answer citation target");
  }
};

/** A copied citation's paragraph mark and numbers, as the chip words them. */
export const useReaderAnswerCitationWordsFormat =
  (): ReaderAnswerCitationWordsFormat => {
    const t = useTranslations();
    const format = useFormatter();
    return {
      paragraphMark: (paragraph) =>
        t("caseLaw.citation.paragraphMark", { paragraph }),
      formatNumber: (value) => format.number(value),
    };
  };

/**
 * The whole answer as Copy gives it: each message as the card shows it, an
 * answer's citations in the words its chips show.
 */
export const readerAnswerCopyTextOf = (
  messages: ReaderAnswer["messages"],
  citationTarget: (
    citation: ReaderAnswerCitation,
  ) => ReaderAnswerCitationTarget,
  format: ReaderAnswerCitationWordsFormat,
): string =>
  messages
    .map((message) =>
      message.role === "assistant"
        ? readerAnswerCopyText(message, (citation, prose) =>
            readerAnswerCitationWords(citationTarget(citation), prose, format),
          )
        : message.content,
    )
    .join("\n\n");

/**
 * Both chips follow the citation the way the card always has. Another
 * decision is drawn the way chat draws it inside an answer: one link per
 * reference, its case number taken from the words that already name it.
 */
const ReaderAnswerCitationChip = ({
  citation,
  language,
  onCitation,
  prose,
  target,
}: ReaderAnswerCitationChipProps) => {
  switch (target.type) {
    case "paragraph":
      return (
        <>
          {prose.citingText}
          <CitationChip
            kind="paragraph"
            language={language}
            onAnchorClick={() => onCitation(citation)}
            reference={target.reference}
          />
        </>
      );
    case "decision":
      // The words become the link only when they end with the case's number;
      // a number named earlier in the run stays prose, and the chip goes to
      // where the model put the marker.
      return citingTextEndsWithCase(
        prose.citingText,
        target.decision.caseNumber,
      ) ? (
        <InlineDecisionCitation
          citingText={withoutTrailingBlanks(prose.citingText)}
          decision={target.decision}
          leadIn={prose.leadIn}
          onOpenInSidePanel={() => onCitation(citation)}
          paragraphNumber={target.paragraphNumber}
        />
      ) : (
        <>
          {prose.citingText}
          <InlineDecisionCitation
            citingText=""
            decision={target.decision}
            leadIn={`${prose.leadIn}${prose.citingText}`}
            onOpenInSidePanel={() => onCitation(citation)}
            paragraphNumber={target.paragraphNumber}
          />
        </>
      );
    case "pending":
      return (
        <>
          {prose.citingText}
          <PendingCitedDecisionChip decisionId={citation.decisionId} />
        </>
      );
    case "unresolved":
      // Nothing is drawn at the marker, so the space before it goes too.
      return withoutTrailingBlanks(prose.citingText);
    default:
      target satisfies never;
      return panic("Unhandled reader answer citation target");
  }
};

type ReaderAnswerActionsProps = {
  answer: ReaderAnswer;
  /** The answer as the card shows it, citations in words (`readerAnswerCopyText`). */
  copyText: string;
  busy: boolean;
  busyReason: string;
  languagePicker: ReactNode;
  /** The reader's own answer, with generation on: it can be changed. */
  ownsGeneration: boolean;
  onDelete: () => void;
  onRegenerate: () => void;
  onVisibility: (visibility: ReaderAnnotationVisibility) => void;
};

/**
 * One quiet row of icon actions, each named by its tooltip. The destructive
 * one waits in the overflow menu, never beside Copy.
 */
const ReaderAnswerActions = ({
  answer,
  copyText,
  busy,
  busyReason,
  languagePicker,
  ownsGeneration,
  onDelete,
  onRegenerate,
  onVisibility,
}: ReaderAnswerActionsProps) => {
  const t = useTranslations();
  return (
    <EntityActions
      actions={
        ownsGeneration
          ? [
              {
                label: t("common.delete"),
                icon: <Trash2Icon aria-hidden="true" />,
                variant: "destructive",
                disabled: busy,
                onClick: onDelete,
              },
            ]
          : []
      }
      label={t("common.actions")}
    >
      <div className="-ms-1 flex items-center gap-0.5">
        <CopyControl iconOnly size="icon-xs" text={copyText} variant="muted" />
        {ownsGeneration && (
          <Button
            aria-label={t("readerAnswers.regenerate")}
            disabled={busy}
            disabledReason={busyReason}
            size="icon-xs"
            type="button"
            variant="muted"
            onClick={onRegenerate}
          >
            <RotateCcwIcon aria-hidden="true" className="size-3.5" />
          </Button>
        )}
        {/* The caller decides who may pick, and says why it is disabled. */}
        {languagePicker}
        {ownsGeneration && (
          <>
            <AnnotationVisibilityToggle
              appearance="action"
              shareLabel={t("readerAnswers.share")}
              targetType="decision"
              visibility={answer.visibility}
              disabled={busy}
              onToggle={() =>
                onVisibility(
                  answer.visibility === "private" ? "shared" : "private",
                )
              }
            />
            <EntityActionsButton
              align="start"
              disabledReason={busy ? busyReason : undefined}
            />
          </>
        )}
      </div>
    </EntityActions>
  );
};

type ReaderAnswerFollowUpProps = {
  busy: boolean;
  busyReason: string;
  composerRef: RefObject<HTMLTextAreaElement | null>;
  /** The draft, kept by the card so minimising it keeps what was typed. */
  question: string;
  onQuestionChange: (question: string) => void;
  onSubmit: () => void;
};

/**
 * The chat's follow-up bar in the narrow outline: one line that grows as it
 * is typed, with the send control inside it, no box or button beside it.
 */
const ReaderAnswerFollowUp = ({
  busy,
  busyReason,
  composerRef,
  question,
  onQuestionChange,
  onSubmit,
}: ReaderAnswerFollowUpProps) => {
  const t = useTranslations();
  const empty = question.trim() === "";
  return (
    <Form
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit();
      }}
    >
      <ComposerFrame
        empty={question === ""}
        ring="focus"
        stature="compact"
        text={
          <Textarea
            ref={composerRef}
            appearance="composer"
            aria-label={t("readerAnswers.followUp")}
            dir={contentDir(question)}
            disabled={busy}
            maxLength={READER_ANSWER_QUESTION_MAX_LENGTH}
            placeholder={t("readerAnswers.followUp")}
            rows={1}
            value={question}
            onChange={(event) => onQuestionChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) {
                return;
              }
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                onSubmit();
              }
            }}
          />
        }
        trailing={
          <Button
            aria-label={t("readerAnswers.send")}
            disabled={busy || empty}
            disabledReason={
              busy ? busyReason : t("readerAnswers.followUpRequired")
            }
            size="icon-round"
            type="submit"
            variant="composer"
          >
            <ArrowUpIcon aria-hidden="true" className="size-3.5" />
          </Button>
        }
      />
    </Form>
  );
};

export type ReaderAnswerCardProps = {
  answer: ReaderAnswer;
  generationMode: "enabled" | "gated";
  onFollowUp: (question: string) => void;
  onRegenerate: () => void;
  onDelete: () => void;
  onVisibility: (visibility: ReaderAnnotationVisibility) => void;
  onCitation: (citation: ReaderAnswerCitation) => void;
  active: boolean;
  openRevision: number;
  citationTarget: (
    citation: ReaderAnswerCitation,
  ) => ReaderAnswerCitationTarget;
  /** The open decision's language. */
  language: string;
  onOpen: () => void;
  busy: boolean;
  languagePicker?: ReactNode;
};

export const ReaderAnswerCard = ({
  answer,
  generationMode,
  onFollowUp,
  onRegenerate,
  onDelete,
  onVisibility,
  onCitation,
  active,
  openRevision,
  citationTarget,
  language,
  onOpen,
  busy,
  languagePicker,
}: ReaderAnswerCardProps) => {
  const t = useTranslations();
  const citationWordsFormat = useReaderAnswerCitationWordsFormat();
  const [display, setDisplay] = useState<"expanded" | "minimised">("expanded");
  const [question, setQuestion] = useState("");
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const cardRef = useRef<HTMLElement>(null);
  const observerRef = useRef<IntersectionObserver>(null);
  const revealedRevision = useRef<number | null>(null);
  const visibility = useRef<
    "awaiting-reveal" | "awaiting-visible" | "tracking"
  >("tracking");
  const [previousOpenRevision, setPreviousOpenRevision] =
    useState(openRevision);
  if (previousOpenRevision !== openRevision) {
    setPreviousOpenRevision(openRevision);
    if (active) {
      setDisplay("expanded");
    }
  }
  const expanded = busy || display === "expanded";
  const busyReason = t(
    answer.messages.some((message) => message.status === "streaming")
      ? "readerAnswers.loading"
      : "readerAnswers.waitForCurrentAction",
  );
  const [card, setCard] = useState<HTMLElement | null>(null);
  const attachCard = useComposedRefs(cardRef, setCard);
  // A card scrolled out of view minimises itself, unless it is the one being
  // revealed. Registered before paint, so the reveal frame below finds it.
  useLayoutSyncEffect(() => {
    if (card === null) {
      return undefined;
    }
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting && visibility.current !== "awaiting-reveal") {
          visibility.current = "tracking";
        } else if (visibility.current === "tracking") {
          setDisplay("minimised");
        }
      }
    });
    observerRef.current = observer;
    observer.observe(card);
    return () => {
      observer.disconnect();
      observerRef.current = null;
    };
  }, [card]);
  useLayoutSyncEffect(() => {
    if (!active) {
      visibility.current = "tracking";
      revealedRevision.current = null;
      return undefined;
    }
    if (revealedRevision.current === openRevision) {
      return undefined;
    }
    // Ignore the observer's pre-scroll sample until the revealed card is seen.
    visibility.current = "awaiting-reveal";
    // Card expansion and the gutter's measured placement commit before this frame.
    const frame = requestAnimationFrame(() => {
      revealedRevision.current = openRevision;
      const node = cardRef.current;
      if (node === null) {
        return;
      }
      node.scrollIntoView({ behavior: "instant", block: "nearest" });
      // Reobserve for a fresh post-scroll sample, even if the card was visible.
      observerRef.current?.disconnect();
      observerRef.current?.takeRecords();
      visibility.current = "awaiting-visible";
      observerRef.current?.observe(node);
      composerRef.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [active, openRevision]);
  const open = () => {
    setDisplay("expanded");
    onOpen();
  };
  const submit = () => {
    const trimmed = question.trim();
    if (trimmed === "" || busy) {
      return;
    }
    onFollowUp(trimmed);
    setQuestion("");
  };
  const lastAssistant = answer.messages.findLast(
    (message) => message.role === "assistant",
  );
  const ownsGeneration = answer.mine && generationMode === "enabled";
  const invalidCitationCount = answer.messages.reduce(
    (count, message) => count + message.invalidCitationCount,
    0,
  );
  return (
    <section
      aria-label={t("readerAnswers.title")}
      aria-busy={busy}
      className="reader-chrome bg-background flex flex-col gap-2 rounded-md p-2 text-xs shadow-sm"
      data-reader-answer-id={answer.id}
      ref={attachCard}
    >
      <div className="flex items-center justify-between gap-1">
        <TruncatedText className="text-foreground-muted">
          {answer.anchor.spans.map(({ quote }) => quote).join(" ")}
        </TruncatedText>
        <Button
          className="min-h-11 shrink-0"
          size="sm"
          type="button"
          variant="ghost"
          onClick={() => {
            if (expanded) {
              setDisplay("minimised");
            } else {
              open();
            }
          }}
          disabled={busy}
          disabledReason={busyReason}
          aria-expanded={expanded}
        >
          {expanded ? t("readerAnswers.minimise") : t("readerAnswers.expand")}
        </Button>
      </div>
      {expanded ? (
        <>
          <div aria-live="polite" className="space-y-2">
            {answer.messages.map((message) => (
              <div
                key={message.id}
                className={cn(
                  message.role === "user"
                    ? "text-foreground-muted"
                    : "text-foreground",
                )}
              >
                {message.content !== "" &&
                  (message.role === "assistant" ? (
                    <ReaderAnswerMarkdown
                      content={message.content}
                      status={message.status}
                      citations={message.citations}
                      renderCitation={(citation, prose) => (
                        <ReaderAnswerCitationChip
                          citation={citation}
                          language={language}
                          onCitation={onCitation}
                          prose={prose}
                          target={citationTarget(citation)}
                        />
                      )}
                    />
                  ) : (
                    <p className="wrap-break-word whitespace-pre-wrap">
                      {message.content}
                    </p>
                  ))}
                {message.status === "streaming" && message.content === "" && (
                  <div
                    role="status"
                    aria-label={t("readerAnswers.loading")}
                    className="space-y-2 py-1"
                  >
                    <Skeleton className="h-3 w-full rounded-sm" />
                    <Skeleton className="h-3 w-5/6 rounded-sm" />
                    <Skeleton className="h-3 w-2/3 rounded-sm" />
                  </div>
                )}
              </div>
            ))}
          </div>
          {invalidCitationCount > 0 && (
            <p className="text-foreground-muted">
              {t("readerAnswers.invalidCitations", {
                count: invalidCitationCount,
              })}
            </p>
          )}
          <ReaderAnswerActions
            answer={answer}
            copyText={readerAnswerCopyTextOf(
              answer.messages,
              citationTarget,
              citationWordsFormat,
            )}
            busy={busy}
            busyReason={busyReason}
            languagePicker={languagePicker}
            ownsGeneration={ownsGeneration}
            onDelete={onDelete}
            onRegenerate={onRegenerate}
            onVisibility={onVisibility}
          />
          {ownsGeneration && (
            <ReaderAnswerFollowUp
              busy={busy}
              busyReason={busyReason}
              composerRef={composerRef}
              question={question}
              onQuestionChange={setQuestion}
              onSubmit={submit}
            />
          )}
        </>
      ) : (
        <Button className="w-full" onClick={open} variant="plain">
          {/* The answer's words, not its Markdown: no "**", no markers. */}
          {/* Pressing it opens the whole answer, so the cut needs no hint. */}
          <TruncatedText
            className="text-foreground-muted text-start"
            hint={false}
            lines={2}
          >
            {(lastAssistant === undefined
              ? ""
              : readerAnswerPreviewText(lastAssistant)) ||
              t("readerAnswers.expand")}
          </TruncatedText>
        </Button>
      )}
    </section>
  );
};
