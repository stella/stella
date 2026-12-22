import type { MouseEvent, ReactNode } from "react";

import { useNavigate } from "@tanstack/react-router";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { resolveLegalCitationLinks } from "@stll/api-contract/legal-citation-links";
import { isPlainPrimaryClick } from "@stll/decision-reader/citation-click";
import { ReferencePeek } from "@stll/decision-reader/reference-peek";
import { sanitizeHref } from "@stll/decision-reader/sanitize-href";
import { BidiText } from "@stll/ui/bidi-text";
import { DocumentIdentityBadge } from "@stll/ui/document-identity-badge";
import { LandmarkIcon } from "@stll/ui/icons";
import { LEGAL_TEXT_CLASS_NAME } from "@stll/ui/prose";
import { cn } from "@stll/ui/utils";

import type { DecisionCitationMetadata } from "@/components/references/decision-citation-chip.logic";
import { DECISION_CITATION_PRESENTATION } from "@/components/references/decision-citation-presentation.logic";
import type { DecisionCitationPresentation } from "@/components/references/decision-citation-presentation.logic";
import { UNDERLINED_CITATION_CLASS_NAME } from "@/components/references/underlined-citation";
import { env } from "@/env";
import { useFormatter } from "@/i18n/formatting-context";
import { formatDecisionDate } from "@/lib/decision-date";
import { detached } from "@/lib/detached";

type DecisionCitationChipShared = {
  decision: DecisionCitationMetadata;
  passage?: ReactNode;
  /** A complete, lazily mounted preview for surfaces with richer metadata. */
  preview?: ReactNode;
  /** What the surface can check about the citation, last on its card. */
  check?: ReactNode;
  /** Opens the decision beside the text; omitted where nothing can dock. */
  onOpenInSidePanel?: (() => void) | undefined;
};

/**
 * A reference inside the text of a decision being read. The chip decorates
 * the court's own characters and draws nothing else into the text flow: no
 * badge, no case number, no paragraph mark, so the paragraph still reads,
 * selects and copies as the court wrote it, punctuation included. Who the
 * reference names is in the trigger's accessible name and its preview.
 *
 * Every drawing that adds words is unrepresentable here, not merely unused.
 */
type DecisionCitationOverSourceText = {
  /** The characters of the decision text the reference was found at. */
  sourceText: ReactNode;
  presentation?: never;
  paragraphNumber?: never;
  label?: never;
  citingText?: never;
  triggerClassName?: never;
};

/**
 * Prose that already names the decision ("III. ÚS 2429/24") after the court
 * was named in full words. It becomes the trigger itself, quietly underlined,
 * instead of being followed by a badge that repeats the court.
 */
type DecisionCitationUnderlinedLabel = {
  sourceText?: never;
  label: ReactNode;
  /** The court's own number on the cited block; null when it printed none. */
  paragraphNumber?: number | null | undefined;
  presentation?: never;
  citingText?: never;
  triggerClassName?: never;
};

/**
 * A caller-formatted trigger (such as a citation list row) that owns its own
 * layout. Mutually exclusive with `presentation`, so a pre-formatted trigger
 * can never also append a landmark icon, second badge, or second docket.
 */
type DecisionCitationCustomTrigger = {
  sourceText?: never;
  label?: never;
  citingText: ReactNode;
  triggerClassName?: string | undefined;
  presentation?: never;
  paragraphNumber?: never;
};

/** A decision badge chip drawn on a surface of its own: an answer, a list, a card. */
type DecisionCitationBadgeChip = {
  sourceText?: never;
  label?: never;
  citingText?: never;
  triggerClassName?: never;
  presentation?: DecisionCitationPresentation | undefined;
  /** The court's own number on the cited block; null when it printed none. */
  paragraphNumber?: number | null | undefined;
};

/** How a decision chip draws itself: over source text, underlined label, custom trigger, or badge chip. */
export type DecisionCitationDrawing =
  | DecisionCitationOverSourceText
  | DecisionCitationUnderlinedLabel
  | DecisionCitationCustomTrigger
  | DecisionCitationBadgeChip;

export type DecisionCitationChipProps = DecisionCitationChipShared &
  DecisionCitationDrawing;

const DecisionCitationLabel = ({
  decision,
  presentation,
  paragraphNumber,
}: {
  decision: DecisionCitationMetadata;
  presentation: DecisionCitationPresentation;
  /** The court's number, already in the reader's formatting locale. */
  paragraphNumber: string | null;
}) => {
  const t = useTranslations();
  const paragraph =
    paragraphNumber === null ? null : (
      <span className="whitespace-nowrap">
        {t("caseLaw.citation.paragraphMark", { paragraph: paragraphNumber })}
      </span>
    );
  const badge = (
    <DocumentIdentityBadge
      identity={{
        kind: "decision",
        courtAbbreviation: decision.courtShortCode,
      }}
    />
  );
  switch (presentation) {
    case DECISION_CITATION_PRESENTATION.compact:
      return paragraph === null ? (
        badge
      ) : (
        <span className="inline-flex items-baseline gap-1">
          {badge} {paragraph}
        </span>
      );
    case DECISION_CITATION_PRESENTATION.expanded:
      return (
        <span className="inline-flex items-baseline gap-1">
          <LandmarkIcon aria-hidden="true" className="size-3 shrink-0" />
          {badge} <BidiText as="span">{decision.caseNumber}</BidiText>
          {paragraph === null ? null : <> {paragraph}</>}
        </span>
      );
    case DECISION_CITATION_PRESENTATION.inline:
      // Inside a line of prose: the badge takes the text's face as a non-underlined
      // prefix, while the docket inherits font weight and carries the same dotted
      // underline cue as badge-less inline citations. The space text nodes are
      // ignored by flex layout (gap-1 controls visual spacing) while preserving
      // word boundaries in textContent and copy/paste.
      return (
        <span className="inline-flex items-baseline gap-1 whitespace-nowrap tabular-nums">
          <DocumentIdentityBadge
            identity={{
              kind: "decision",
              courtAbbreviation: decision.courtShortCode,
            }}
            size="prose"
          />{" "}
          <span
            className={cn(
              UNDERLINED_CITATION_CLASS_NAME,
              "group-hover/citation:decoration-foreground-muted group-data-[popup-open]/citation:decoration-foreground-muted",
            )}
          >
            <BidiText as="span">{decision.caseNumber}</BidiText>
          </span>
          {paragraph === null ? null : <> {paragraph}</>}
        </span>
      );
    default:
      presentation satisfies never;
      return panic(
        `Unhandled decision citation presentation: ${String(presentation)}`,
      );
  }
};

/** How the trigger sits in its line, by what it draws. */
const triggerShapeClassName = ({
  sourceText,
  label,
  citingText,
  triggerClassName,
}: {
  sourceText: ReactNode;
  label: ReactNode;
  citingText: ReactNode;
  triggerClassName: string | undefined;
}): string => {
  if (sourceText !== undefined || label !== undefined) {
    return UNDERLINED_CITATION_CLASS_NAME;
  }
  if (citingText !== undefined) {
    return cn("rounded-sm", triggerClassName);
  }
  return "inline-flex items-baseline rounded-sm align-baseline no-underline";
};

const DecisionCitationTriggerContent = ({
  citingText,
  decision,
  label,
  paragraph,
  presentation,
  sourceText,
}: {
  citingText: ReactNode;
  decision: DecisionCitationMetadata;
  label: ReactNode;
  /** The court's number, already in the reader's formatting locale. */
  paragraph: string | null;
  presentation: DecisionCitationPresentation;
  sourceText: ReactNode;
  // Explicit ReactNode: returning `sourceText` infers a type containing
  // React 19's Promise<AwaitedReactNode> member, which promise-function-async
  // would otherwise flag on this sync component.
}): ReactNode => {
  const t = useTranslations();
  if (sourceText !== undefined) {
    return sourceText;
  }
  if (citingText !== undefined) {
    return citingText;
  }
  if (label !== undefined) {
    return (
      <>
        {label}
        {paragraph !== null && (
          <span className="ms-1 whitespace-nowrap">
            {t("caseLaw.citation.paragraphMark", { paragraph })}
          </span>
        )}
      </>
    );
  }
  return (
    <DecisionCitationLabel
      decision={decision}
      presentation={presentation}
      paragraphNumber={paragraph}
    />
  );
};

/**
 * The same decision annotation in answers, provenance cards and reader text.
 * Surfaces render it through `CitationChip`, which owns citation kinds. Over
 * a decision's own text it is drawn with `sourceText`, and the trigger is
 * then those characters exactly.
 */
export const DecisionCitationChip = (props: DecisionCitationChipProps) => {
  const { check, decision, passage, preview, onOpenInSidePanel, sourceText } =
    props;
  const label = props.label;
  const citingText = props.citingText;
  const triggerClassName = props.triggerClassName;
  const presentation =
    props.presentation ?? DECISION_CITATION_PRESENTATION.compact;
  const paragraphNumber = props.paragraphNumber ?? null;
  const t = useTranslations();
  const format = useFormatter();
  const navigate = useNavigate();
  const date =
    formatDecisionDate(decision.decisionDate, format) ??
    t("caseLaw.citation.dateUnavailable");
  // Formatted once, in the formatting locale, which may differ from the UI
  // language (an Arabic numbering system, a grouping preference).
  const paragraph =
    paragraphNumber === null ? null : format.number(paragraphNumber);
  const reference =
    paragraph === null
      ? t("caseLaw.citation.referenceLabel", {
          court: decision.court,
          caseNumber: decision.caseNumber,
          date,
        })
      : t("caseLaw.citation.paragraphReferenceLabel", {
          court: decision.court,
          caseNumber: decision.caseNumber,
          date,
          paragraph,
        });
  const links = resolveLegalCitationLinks({
    url: decision.readerUrl,
    sourceUrl: decision.originalUrl,
    appOrigins: new Set([
      new URL(env.VITE_PUBLIC_APP_URL).origin,
      ...(typeof window === "undefined" ? [] : [window.location.origin]),
    ]),
  });
  if (links.type !== "decision") {
    return panic("Decision citation must resolve to its internal reader");
  }
  const readerUrl = new URL(links.url);
  // The resolver validates a served reader route; native navigation stays on
  // this deployment even when source metadata names the public app origin.
  const readerHref = `${readerUrl.pathname}${readerUrl.search}${readerUrl.hash}`;
  const originalUrl = sanitizeHref(links.source_url) ?? null;
  // A plain click opens the full page in the app; every browser gesture
  // follows the href.
  const onOpenPage = (event: MouseEvent<HTMLAnchorElement>) => {
    if (!isPlainPrimaryClick(event)) {
      return;
    }
    event.preventDefault();
    detached(navigate({ href: readerHref }), "decision-citation.open-page");
  };
  const body =
    preview === undefined &&
    paragraph === null &&
    passage === undefined &&
    check === undefined ? undefined : (
      <>
        {preview}
        {preview === undefined && paragraph !== null && (
          <span className="text-sm">
            {t("caseLaw.citation.paragraphLabel", { paragraph })}
          </span>
        )}
        {passage !== undefined && (
          <div
            className={cn(LEGAL_TEXT_CLASS_NAME, "text-sm whitespace-pre-wrap")}
            dir="auto"
          >
            {passage}
          </div>
        )}
        {check}
      </>
    );

  return (
    <ReferencePeek
      body={body}
      header={{
        primary: decision.caseNumber,
        meta: [
          { part: "court", text: decision.court },
          { part: "date", text: date },
        ],
      }}
      target={{
        kind: "decision",
        actions: {
          openInSidePanel: onOpenInSidePanel ?? null,
          openInStella: (
            <a
              aria-label={t("common.openInStella")}
              href={sanitizeHref(readerHref)}
              onClick={onOpenPage}
            />
          ),
          openOriginal: originalUrl,
        },
      }}
      trigger={{
        type: "link",
        element: (
          <a
            aria-label={reference}
            className={cn(
              "group/citation focus-visible:ring-ring focus-visible:ring-2 focus-visible:outline-none",
              triggerShapeClassName({
                sourceText,
                label,
                citingText,
                triggerClassName,
              }),
            )}
            data-citation-presentation={
              sourceText === undefined &&
              label === undefined &&
              citingText === undefined
                ? presentation
                : undefined
            }
            data-decision-citation={decision.decisionId}
            href={sanitizeHref(readerHref)}
          />
        ),
      }}
    >
      <DecisionCitationTriggerContent
        citingText={citingText}
        decision={decision}
        label={label}
        paragraph={paragraph}
        presentation={presentation}
        sourceText={sourceText}
      />
    </ReferencePeek>
  );
};
