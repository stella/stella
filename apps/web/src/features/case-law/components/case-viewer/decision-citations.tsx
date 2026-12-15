import { useState } from "react";

import { useInfiniteQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import type {
  CitationTextIncompleteReason,
  DecisionTextWithheldReason,
} from "@stll/api-contract/case-law-text-field";
import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { DocumentIdentityBadge } from "@stll/ui/document-identity-badge";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { CitedDecisionLink } from "@/components/legal-reader/cited-decision-link";
import {
  CITATION_TREATMENT_DOT,
  CITATION_TREATMENT_LABEL,
  CITATION_TREATMENT_ORDER,
} from "@/features/case-law/citation-treatment";
import type {
  CitationTreatment,
  CitedDecisionAddress,
  DecisionCitation,
} from "@/features/case-law/citation-treatment";
import { decisionCitationsInfiniteOptions } from "@/features/case-law/queries/citations";
import type { CitationDirection } from "@/features/case-law/queries/citations";
import { useFormatter } from "@/i18n/formatting-context";
import type { TranslationKey } from "@/i18n/types";
import { optionalArray } from "@/lib/arrays";
import { formatDecisionDate } from "@/lib/decision-date";
import { detached } from "@/lib/detached";
import { decisionDocumentIdentity } from "@/lib/legal/document-identity";
import type { SafeId } from "@/lib/safe-id";

type DecisionCitationsProps = {
  /** The decision being read, as a citation names it. */
  decision: CitedDecisionAddress;
  decisionId: SafeId<"caseLawDecision">;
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
}: DecisionCitationsProps & {
  direction: CitationDirection;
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
    <div className="flex flex-col gap-3">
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

const CITATION_TEXT_EMPTY_MESSAGE = {
  absent_ast: "caseLaw.viewer.textPending",
  gate_failed: "caseLaw.viewer.textReadFailed",
  not_published: "inspector.review.passageUnavailable",
  redistribution_withheld: "inspector.review.passageUnavailable",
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
        className="hover:bg-muted/60 grid w-full grid-cols-[auto_minmax(0,1fr)_auto] items-baseline gap-x-2 gap-y-0.5 rounded-md px-1.5 py-1 text-start text-xs"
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
