import { useState } from "react";
import type { MouseEvent, ReactNode } from "react";

import { useQuery } from "@tanstack/react-query";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { READER_COPY_MODES } from "@stll/api-contract/legal-reader-annotations";
import { NATIONAL_CITATION_STYLE } from "@stll/citations/citation-style";
import { formatNationalDecision } from "@stll/citations/national-decision";
import {
  citationStyleChoice,
  citePrimarySource,
} from "@stll/citations/primary-citation";
import type { PrimarySource } from "@stll/citations/primary-citation";
import { quotationMarksFor } from "@stll/citations/quotation";
import { isPlainPrimaryClick } from "@stll/decision-reader/citation-click";
import { decisionCaseName } from "@stll/decision-reader/decision-text.logic";
import { sanitizeHref } from "@stll/decision-reader/sanitize-href";
import { answerQuoteKey, quotePieces } from "@stll/legal-ast/answer-quote";
import { parseDocumentAst } from "@stll/legal-ast/document-ast";
import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import {
  AlertTriangleIcon,
  BookTextIcon,
  CircleCheckIcon,
} from "@stll/ui/icons";
import { PopoverPanel } from "@stll/ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "@stll/ui/tooltip";

import {
  answerQuoteState,
  quoteTextOf,
} from "@/components/chat/answer-quote.logic";
import type { AnswerQuoteState } from "@/components/chat/answer-quote.logic";
import { openReadCaseLawDecision } from "@/components/chat/case-law-open";
import {
  useAnswerCitedDecisions,
  useAnswerQuoteChecks,
} from "@/components/chat/chat-decision-citation";
import { useCopyControl } from "@/components/copy-control";
import { CopySplitButton } from "@/components/copy-split-button";
import {
  CitationCopyOptions,
  citedQuoteText,
} from "@/components/legal-reader/citation-copy-options";
import { CitationStyleLine } from "@/components/legal-reader/citation-style-line";
import { decisionCitationMetadata } from "@/components/references/decision-citation-chip.logic";
import { useOpenDecisionTab } from "@/features/case-law/open-decision-tab";
import { decisionOptions } from "@/features/case-law/queries/decisions";
import { useFormatter } from "@/i18n/formatting-context";
import { parseDecisionDate } from "@/lib/decision-date";
import { detached } from "@/lib/detached";
import { useCitationStyles } from "@/lib/organization/use-citation-style";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";

type VerifiedQuote = Extract<AnswerQuoteState, { type: "verified" }>;

const answerQuoteMarker = (state: AnswerQuoteState): string => {
  switch (state.type) {
    case "verified":
    case "unverified":
      return state.type;
    case "plain":
      return "";
    default:
      state satisfies never;
      return panic("Unhandled answer quote state");
  }
};

const UnverifiedQuoteNote = () => {
  const t = useTranslations();
  return (
    <figcaption className="text-muted-foreground mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 ps-3.5 text-xs not-italic">
      <span className="text-warning-foreground inline-flex items-center gap-1 font-medium">
        <AlertTriangleIcon aria-hidden="true" className="size-3.5" />
        {t("chat.answerQuote.unverified")}
      </span>
      <span aria-hidden="true" className="text-foreground-placeholder">
        ·
      </span>
      <span>{t("chat.answerQuote.unverifiedHint")}</span>
    </figcaption>
  );
};

const QuoteAttribution = ({
  quote,
  verified,
}: {
  quote: string;
  verified: VerifiedQuote;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const { open } = useOpenDecisionTab();
  const [copyOpen, setCopyOpen] = useState(false);
  // Each format is a citation around the quote, which no selection of the
  // answer reproduces, so only a chosen format confirms.
  const quoteCopy = useCopyControl({ confirmation: "in-place" });
  const { decision, located } = verified;
  const metadata = decisionCitationMetadata(decision);
  const readerHref = `${metadata.readerUrl}#${encodeURIComponent(located.anchorId)}`;
  const styles = useCitationStyles();
  const source = {
    type: "decision",
    caseNumber: decision.caseNumber,
    caseNumberType: decision.caseNumberType,
    country: decision.country,
    court: decision.court,
    decisionDate: parseDecisionDate(decision.decisionDate),
    decisionType: decision.decisionType ?? null,
    ecli: decision.ecli ?? null,
    name: decisionCaseName({
      ast: parseDocumentAst(decision.documentAst),
      caseNumber: decision.caseNumber,
    }),
    paragraph:
      located.paragraph === null
        ? null
        : { first: located.paragraph, last: located.paragraph },
    pincite: null,
  } as const satisfies PrimarySource;
  const citation = citePrimarySource(
    source,
    styles?.primary.style ?? NATIONAL_CITATION_STYLE,
  );
  const styleChoice =
    styles === null ? null : citationStyleChoice(source, styles.primary);
  const citedQuote =
    citation === null
      ? null
      : {
          citation,
          marks: quotationMarksFor({
            country: decision.country,
            language: decision.language,
          }),
          quote,
        };
  const place =
    located.paragraph === null
      ? decision.caseNumber
      : `${decision.caseNumber}, ${t("caseLaw.citation.paragraphMark", {
          paragraph: format.number(located.paragraph),
        })}`;
  // The decision opens beside the answer, at the paragraph the quotation
  // comes from; modifier clicks keep the link's native behaviour.
  const openAtQuote = (event: MouseEvent<HTMLElement>) => {
    if (!isPlainPrimaryClick(event)) {
      return;
    }
    event.preventDefault();
    detached(
      openReadCaseLawDecision(decision, open, { anchorId: located.anchorId }),
      "answer-quote.open",
    );
  };

  return (
    <figcaption className="text-muted-foreground mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 ps-3.5 text-xs not-italic">
      <span className="text-success inline-flex items-center gap-1 font-medium">
        <CircleCheckIcon aria-hidden="true" className="size-3.5" />
        {t("chat.answerQuote.verified")}
      </span>
      <span aria-hidden="true" className="text-foreground-placeholder">
        ·
      </span>
      <Tooltip>
        <TooltipTrigger
          render={
            <a
              className="hover:text-foreground focus-visible:ring-ring decoration-foreground-placeholder hover:decoration-foreground-muted rounded-xs underline underline-offset-2 focus-visible:ring-2 focus-visible:outline-none"
              href={sanitizeHref(readerHref)}
              onClick={openAtQuote}
            />
          }
        >
          <BidiText as="span">{place}</BidiText>
        </TooltipTrigger>
        <TooltipPopup>
          {t("chat.answerQuote.verifiedHint", {
            source: formatNationalDecision(source) ?? decision.caseNumber,
          })}
        </TooltipPopup>
      </Tooltip>
      <Button
        className="-my-1"
        onClick={openAtQuote}
        render={<a href={sanitizeHref(readerHref)} />}
        size="xs"
        variant="ghost"
      >
        <BookTextIcon aria-hidden="true" className="size-3.5" />
        {t("chat.answerQuote.showInDecision")}
      </Button>
      {citedQuote !== null && (
        <div className="-my-1 inline-flex">
          {/* The chosen format confirms on Copy, where the reader pressed. */}
          <CopySplitButton
            control={quoteCopy}
            menu={
              <PopoverPanel
                align="start"
                className="w-[min(29rem,calc(100vw-1rem))]"
              >
                <CitationCopyOptions
                  {...citedQuote}
                  control={quoteCopy}
                  onCopied={() => {
                    setCopyOpen(false);
                  }}
                  {...(styles === null || styleChoice === null
                    ? {}
                    : {
                        styleLine: (
                          <CitationStyleLine
                            {...styleChoice}
                            onChoose={styles.choose}
                          />
                        ),
                      })}
                />
              </PopoverPanel>
            }
            modes={READER_COPY_MODES}
            onCopy={(mode) => {
              detached(
                quoteCopy.copy(citedQuoteText(citedQuote, mode)),
                "answer-quote.copy",
              );
            }}
            onOpenChange={setCopyOpen}
            open={copyOpen}
            surface="popover"
          />
        </div>
      )}
    </figcaption>
  );
};

const QuoteCaption = ({
  quote,
  state,
}: {
  quote: string;
  state: AnswerQuoteState;
}): ReactNode => {
  switch (state.type) {
    case "verified":
      return (
        <QuoteAttribution
          quote={quotePieces(quote).join(" […] ")}
          verified={state}
        />
      );
    case "unverified":
      return <UnverifiedQuoteNote />;
    case "plain":
      return null;
    default:
      state satisfies never;
      return panic("Unhandled answer quote state");
  }
};

/**
 * A quotation in an answer. Set apart as a callout on a hairline rule, in
 * italics, the way a brief sets quoted authority. When a decision the
 * answer cites holds it word for word, it says so, names the paragraph it
 * comes from, and offers the readers' copy formats with a proper citation.
 * When the decisions it cites were checked and none holds it, it says that.
 */
export const AnswerQuote = ({ children }: { children?: ReactNode }) => {
  const citedDecisions = useAnswerCitedDecisions();
  const checks = useAnswerQuoteChecks();
  const text = quoteTextOf(children);
  const check = checks?.get(answerQuoteKey(text));
  // A decision cited through its reader link is not read by the answer; the
  // server's verification names it, and its attribution needs it.
  const verifiedId = check?.type === "verified" ? check.decisionId : null;
  const missingId =
    verifiedId !== null && !citedDecisions.some(({ id }) => id === verifiedId)
      ? verifiedId
      : null;
  const verifiedRead = queryView(
    useQuery({
      ...decisionOptions(missingId ?? ""),
      enabled: missingId !== null,
    }),
  );
  useQueryViewError(verifiedRead, "AnswerQuote:verified-decision");
  const decisions =
    missingId !== null && verifiedRead.type === "items"
      ? [...citedDecisions, verifiedRead.items]
      : citedDecisions;
  const state = answerQuoteState({ quote: text, decisions, checks });

  return (
    <figure className="my-3" data-answer-quote={answerQuoteMarker(state)}>
      <blockquote className="text-foreground-strong-muted border-border border-s-2 ps-3 italic [&>p]:my-1.5">
        {children}
      </blockquote>
      <QuoteCaption quote={text} state={state} />
    </figure>
  );
};
