import { useState } from "react";

import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import type {
  CitationTextIncompleteReason,
  DecisionTextWithheldReason,
} from "@stll/api-contract/case-law-text-field";
import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { DocumentIdentityBadge } from "@stll/ui/document-identity-badge";
import { ChevronRightIcon } from "@stll/ui/icons";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { CitedDecisionLink } from "@/components/legal-reader/cited-decision-link";
import {
  CITATION_TREATMENT_DOT,
  CITATION_TREATMENT_LABEL,
  CITATION_TREATMENT_ORDER,
  citationSummaryIsCapped,
  totalCitations,
} from "@/features/case-law/citation-treatment";
import type {
  CitationTreatment,
  CitationTreatmentCounts,
  CitedDecisionAddress,
  DecisionCitation,
} from "@/features/case-law/citation-treatment";
import {
  CITATION_DIRECTIONS,
  decisionCitationsInfiniteOptions,
  decisionCitationSummaryOptions,
} from "@/features/case-law/queries/citations";
import type { CitationDirection } from "@/features/case-law/queries/citations";
import { useHydrated } from "@/hooks/use-hydrated";
import { useFormatter } from "@/i18n/formatting-context";
import type { TranslationKey } from "@/i18n/types";
import { optionalArray } from "@/lib/arrays";
import { formatDecisionDate } from "@/lib/decision-date";
import { detached } from "@/lib/detached";
import { decisionDocumentIdentity } from "@/lib/legal/document-identity";
import type { SafeId } from "@/lib/safe-id";

const DIRECTION_TITLE = {
  incoming: "caseLaw.viewer.citedBy",
  outgoing: "caseLaw.viewer.cites",
} as const satisfies Record<CitationDirection, TranslationKey>;

type DecisionCitationsProps = {
  /** The decision being read, as a citation names it. */
  decision: CitedDecisionAddress;
  decisionId: SafeId<"caseLawDecision">;
  /** The compact inspector owns the one disclosure around both directions. */
  expanded?: boolean;
};

const CitationDirectionSection = ({
  capped,
  counts,
  decision,
  decisionId,
  direction,
}: DecisionCitationsProps & {
  capped: boolean;
  counts: CitationTreatmentCounts;
  direction: CitationDirection;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  // Collapsed on arrival: the decision opens beside a chat or a results list
  // to be read, and the header already carries the count and the treatments.
  const [open, setOpen] = useState(false);

  return (
    <section className="reader-chrome border-border/60 mb-6 rounded-lg border print:hidden">
      <Button
        aria-expanded={open}
        className="group/plain flex w-full"
        onClick={() => setOpen(!open)}
        variant="plain"
      >
        <span className="text-foreground-strong-muted group-hover/plain:text-foreground flex w-full items-center gap-1.5 px-3 py-2 text-xs font-medium">
          <DirectionalIcon
            className={cn("size-3.5 transition-transform", open && "rotate-90")}
            flip={!open}
            icon={ChevronRightIcon}
          />
          <span>{t(DIRECTION_TITLE[direction])}</span>
          <span className="text-muted-foreground font-normal">
            {capped
              ? `${format.number(totalCitations(counts))}+`
              : t("caseLaw.citation.decisionCount", {
                  count: totalCitations(counts),
                })}
          </span>
        </span>
      </Button>
      {capped ? (
        <p className="text-muted-foreground px-3 ps-8 pb-2 text-xs">
          {t("caseLaw.citation.partialSummary")}
        </p>
      ) : (
        <TreatmentRollup counts={counts} />
      )}
      {open && (
        <DecisionCitationList
          decision={decision}
          decisionId={decisionId}
          direction={direction}
          padded
        />
      )}
    </section>
  );
};

const TreatmentRollup = ({ counts }: { counts: CitationTreatmentCounts }) => {
  const t = useTranslations();
  const present = CITATION_TREATMENT_ORDER.filter(
    (treatment) => counts[treatment] > 0,
  );

  return (
    <ul className="m-0 flex list-none flex-wrap gap-x-3 gap-y-1 px-3 ps-8 pb-2">
      {present.map((treatment) => (
        <li
          className="text-muted-foreground flex items-center gap-1.5 text-[calc(0.7rem*var(--reader-text-scale))]"
          key={treatment}
        >
          <span
            aria-hidden="true"
            className={cn(
              "size-1.5 rounded-full",
              CITATION_TREATMENT_DOT[treatment],
            )}
          />
          <span className="text-foreground-strong-muted tabular-nums">
            {counts[treatment]}
          </span>
          {t(CITATION_TREATMENT_LABEL[treatment])}
        </li>
      ))}
    </ul>
  );
};

type TreatmentGroup = {
  items: DecisionCitation[];
  treatment: CitationTreatment;
};

const groupByTreatment = (
  items: readonly DecisionCitation[],
): TreatmentGroup[] => {
  const groups = new Map<CitationTreatment, DecisionCitation[]>();
  for (const item of items) {
    const group = groups.get(item.treatment);
    if (group === undefined) {
      groups.set(item.treatment, [item]);
      continue;
    }
    group.push(item);
  }

  const ordered: TreatmentGroup[] = [];
  for (const treatment of CITATION_TREATMENT_ORDER) {
    const grouped = groups.get(treatment);
    if (grouped !== undefined) {
      ordered.push({ items: grouped, treatment });
    }
  }
  return ordered;
};

const GROUP_COLLAPSE_LIMIT = 5;

export const DecisionCitationList = ({
  decision,
  decisionId,
  direction,
  padded = false,
}: DecisionCitationsProps & {
  direction: CitationDirection;
  padded?: boolean;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const [expandedGroups, setExpandedGroups] = useState(
    () => new Set<CitationTreatment>(),
  );
  const {
    data,
    fetchNextPage,
    hasNextPage,
    isError,
    isFetchingNextPage,
    refetch,
  } = useInfiniteQuery(decisionCitationsInfiniteOptions(decisionId, direction));

  const items = optionalArray(data?.pages).flatMap((page) => page.items);
  const groups = groupByTreatment(items);

  return (
    <div className={cn("flex flex-col gap-3", padded && "px-3 pb-3")}>
      {isError && (
        <div className="flex items-center gap-2">
          <p className="text-muted-foreground text-xs">
            {t("errors.actionFailed")}
          </p>
          <Button
            onClick={() => {
              detached(refetch(), "case-law.citations-retry");
            }}
            size="sm"
            variant="ghost"
          >
            {t("common.retry")}
          </Button>
        </div>
      )}
      {groups.map((group) => {
        const isGroupExpanded = expandedGroups.has(group.treatment);
        const visibleItems =
          isGroupExpanded || group.items.length <= GROUP_COLLAPSE_LIMIT
            ? group.items
            : group.items.slice(0, GROUP_COLLAPSE_LIMIT);
        const hiddenCount = group.items.length - visibleItems.length;

        return (
          <div className="flex flex-col gap-1" key={group.treatment}>
            <p className="text-muted-foreground flex items-center gap-1.5 text-xs font-medium tabular-nums">
              <span
                aria-hidden="true"
                className={cn(
                  "size-1.5 shrink-0 rounded-full",
                  CITATION_TREATMENT_DOT[group.treatment],
                )}
              />
              <span>
                {t(CITATION_TREATMENT_LABEL[group.treatment])} ·{" "}
                {format.number(group.items.length)}
              </span>
            </p>
            <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
              {visibleItems.map((item) => (
                <CitationRow
                  decision={decision}
                  direction={direction}
                  item={item}
                  key={item.id}
                />
              ))}
            </ul>
            {hiddenCount > 0 && (
              <Button
                className="w-fit"
                onClick={() => {
                  setExpandedGroups((prev) => {
                    const next = new Set(prev);
                    next.add(group.treatment);
                    return next;
                  });
                }}
                size="xs"
                variant="ghost"
              >
                {t("common.showMoreCount", {
                  count: format.number(hiddenCount),
                })}
              </Button>
            )}
          </div>
        );
      })}
      {hasNextPage && (
        <Button
          className="w-fit"
          disabled={isFetchingNextPage}
          disabledReason={t("common.loading")}
          onClick={() => {
            detached(fetchNextPage(), "case-law.citations-more");
          }}
          size="sm"
          variant="ghost"
        >
          {t("common.loadMore")}
        </Button>
      )}
    </div>
  );
};

/**
 * The decisions that cite this one and the decisions it cites, each side
 * headed by how many and how they treat it.
 *
 * Incoming first, because "is this still good law" is the question a reader
 * brings; negative treatment leads every list for the same reason.
 */
export const DecisionCitations = ({
  decision,
  decisionId,
  expanded,
}: DecisionCitationsProps) => {
  const t = useTranslations();
  const {
    data: summary,
    isError,
    refetch,
  } = useQuery(decisionCitationSummaryOptions(decisionId));
  // The summary is prefetched without blocking the route, so whether it is
  // known differs between the server pass and the client's hydration pass.
  // Rendering nothing until hydrated keeps the two passes identical.
  const hydrated = useHydrated();
  const compactExpanded = expanded === true;

  // Absent is the answer for a decision nobody cites. A failed read is not
  // that answer, so it says so and offers a retry instead of disappearing.
  if (!hydrated || summary === undefined) {
    if (!hydrated || !isError) {
      return null;
    }
    return (
      <section className="reader-chrome border-border/60 mb-6 rounded-lg border px-3 py-2 print:hidden">
        <div className="flex items-center gap-2">
          <p className="text-muted-foreground text-xs">
            {t("errors.actionFailed")}
          </p>
          <Button
            onClick={() => {
              detached(refetch(), "case-law.citations-retry");
            }}
            size="sm"
            variant="ghost"
          >
            {t("common.retry")}
          </Button>
        </div>
      </section>
    );
  }

  const incomingTotal = totalCitations(summary.incoming);
  const outgoingTotal = totalCitations(summary.outgoing);
  if (expanded !== undefined) {
    if (!compactExpanded) {
      return null;
    }
    return (
      <div className="flex flex-col gap-3">
        {CITATION_DIRECTIONS.map((direction) =>
          totalCitations(summary[direction]) > 0 ||
          citationSummaryIsCapped(summary, direction) ? (
            <section className="flex flex-col gap-2" key={direction}>
              <h3 className="text-foreground-strong-muted text-xs font-medium">
                {t(DIRECTION_TITLE[direction])}
              </h3>
              <DecisionCitationList
                decision={decision}
                decisionId={decisionId}
                direction={direction}
              />
            </section>
          ) : null,
        )}
      </div>
    );
  }

  if (
    incomingTotal === 0 &&
    outgoingTotal === 0 &&
    !citationSummaryIsCapped(summary, "incoming") &&
    !citationSummaryIsCapped(summary, "outgoing") &&
    !isError
  ) {
    return null;
  }

  return (
    <>
      {(incomingTotal > 0 || citationSummaryIsCapped(summary, "incoming")) && (
        <CitationDirectionSection
          capped={citationSummaryIsCapped(summary, "incoming")}
          counts={summary.incoming}
          decision={decision}
          decisionId={decisionId}
          direction="incoming"
          // A decision tab reuses this component; a new decision starts collapsed.
          key={`${decisionId}-incoming`}
        />
      )}
      {(outgoingTotal > 0 || citationSummaryIsCapped(summary, "outgoing")) && (
        <CitationDirectionSection
          capped={citationSummaryIsCapped(summary, "outgoing")}
          counts={summary.outgoing}
          decision={decision}
          decisionId={decisionId}
          direction="outgoing"
          key={`${decisionId}-outgoing`}
        />
      )}
    </>
  );
};

const CITATION_TEXT_EMPTY_MESSAGE = {
  absent_ast: "caseLaw.viewer.textPending",
  gate_failed: "caseLaw.viewer.textReadFailed",
  missing_text: "inspector.review.passageUnavailable",
  source_licence: "inspector.review.passageUnavailable",
  text_changed: "caseLaw.viewer.textReadFailed",
} as const satisfies Record<
  CitationTextIncompleteReason | DecisionTextWithheldReason,
  TranslationKey
>;

export const UnresolvedCitationRow = ({
  item,
}: {
  // An unresolved citation names no decision, so it carries no identity.
  item: {
    citationText: string | null;
    textIncompleteReason: CitationTextIncompleteReason | null;
    textWithheldReason: DecisionTextWithheldReason | null;
  };
}) => {
  const t = useTranslations();
  const reason = item.textWithheldReason ?? item.textIncompleteReason;

  return (
    <li className="text-muted-foreground flex items-baseline gap-2 px-1.5 py-1 text-xs">
      {item.citationText === null ? (
        <span
          className="text-muted-foreground"
          data-text-unavailable-reason={reason ?? undefined}
        >
          {t(
            reason === null
              ? "inspector.review.passageUnavailable"
              : CITATION_TEXT_EMPTY_MESSAGE[reason],
          )}
        </span>
      ) : (
        <BidiText as="span">{item.citationText}</BidiText>
      )}
      <span className="text-muted-foreground text-[calc(0.7rem*var(--reader-text-scale))]">
        {t("caseLaw.citation.unresolved")}
      </span>
    </li>
  );
};

const CitationRow = ({
  decision,
  direction,
  item,
}: {
  decision: CitedDecisionAddress;
  direction: CitationDirection;
  item: DecisionCitation;
}) => {
  const format = useFormatter();

  if (item.decision === null) {
    return <UnresolvedCitationRow item={item} />;
  }

  const decided = formatDecisionDate(item.decision.decisionDate, format);
  const decisionType = item.decision.decisionType?.trim();
  const subtitle = decisionType
    ? `${item.decision.court} · ${decisionType}`
    : item.decision.court;
  // Incoming: the far decision's text names this one. Outgoing: this
  // decision's text names the far one. The passage is quoted from whichever
  // text does the naming, and names whichever decision is cited there.
  const cited = direction === "incoming" ? decision : item.decision;
  const textDecisionId =
    direction === "incoming" ? item.decision.id : decision.id;

  return (
    <li className="[&>[data-citation-kind]]:block">
      <CitedDecisionLink
        className="hover:bg-muted/60 grid w-full grid-cols-[auto_minmax(0,1fr)_auto] items-baseline gap-x-2 gap-y-0.5 rounded-md px-1.5 py-1 text-start text-xs transition-colors"
        decision={item.decision}
        passage={
          item.citationText === null
            ? undefined
            : {
                type: "citation",
                citation: {
                  citationText: item.citationText,
                  decision: cited,
                  id: item.id,
                  sectionIndex: item.sectionIndex,
                  treatment: item.treatment,
                },
                textDecisionId,
              }
        }
        treatment={item.treatment}
      >
        <DocumentIdentityBadge
          identity={decisionDocumentIdentity(item.decision)}
          size="inline"
        />
        <TruncatedText
          className="text-foreground min-w-0 font-medium"
          render={<BidiText as="span" />}
        >
          {item.decision.caseNumber}
        </TruncatedText>
        <span className="text-muted-foreground shrink-0 text-xs tabular-nums">
          {decided}
        </span>
        <TruncatedText
          className="text-muted-foreground col-span-2 col-start-2 min-w-0 text-xs"
          render={<BidiText as="span" />}
        >
          {subtitle}
        </TruncatedText>
      </CitedDecisionLink>
    </li>
  );
};
