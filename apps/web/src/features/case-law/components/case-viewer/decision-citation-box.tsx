import { useState } from "react";

import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@stll/ui/tabs";

import { LibraryDecisionBacklinksSection } from "@/components/legal-reader/library-backlinks-section";
import type { CitedDecisionAddress } from "@/features/case-law/citation-treatment";
import {
  citationSummaryIsCapped,
  knownTotalCitations,
} from "@/features/case-law/citation-treatment";
import { CitationHeader } from "@/features/case-law/components/case-viewer/citation-header";
import { DecisionCitationList } from "@/features/case-law/components/case-viewer/decision-citations";
import { ProvisionsCited } from "@/features/case-law/components/case-viewer/provisions-cited";
import { decisionCitationSummaryOptions } from "@/features/case-law/queries/citations";
import type { CitationDirection } from "@/features/case-law/queries/citations";
import { decisionProvisionsInfiniteOptions } from "@/features/case-law/queries/provisions";
import { useHydrated } from "@/hooks/use-hydrated";
import { useFormatter } from "@/i18n/formatting-context";
import { optionalArray } from "@/lib/arrays";
import { detached } from "@/lib/detached";
import type { SafeId } from "@/lib/safe-id";

type CitationBoxTab = "incoming" | "outgoing" | "provisions";

type DecisionCitationBoxProps = {
  decision: CitedDecisionAddress;
  decisionDate: string | null;
  decisionId: SafeId<"caseLawDecision">;
};

/** `null` is still loading; `unstated` has no number the reader may be told. */
type CitationBoxCount = number | "unstated" | null;

const CountLabel = ({
  capped,
  count,
  format,
  label,
}: {
  capped: boolean;
  count: CitationBoxCount;
  format: (value: number) => string;
  label: string;
}) => (
  <span className="tabular-nums">
    {label}
    {count === "unstated" ? "" : ` ${count === null ? "…" : format(count)}`}
    {capped && count !== "unstated" ? "+" : ""}
  </span>
);

const isCitationBoxTab = (value: unknown): value is CitationBoxTab =>
  value === "incoming" || value === "outgoing" || value === "provisions";

/** Segmented citation bar and flat tab panels for the inspector reader. */
export const DecisionCitationBox = ({
  decision,
  decisionDate,
  decisionId,
}: DecisionCitationBoxProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const [activeTab, setActiveTab] = useState<CitationBoxTab | null>(null);
  const hydrated = useHydrated();
  const {
    data: summary,
    isError: summaryError,
    refetch: refetchSummary,
  } = useQuery(decisionCitationSummaryOptions(decisionId));
  const { data: provisions, isError: provisionsError } = useInfiniteQuery(
    decisionProvisionsInfiniteOptions(decisionId),
  );

  if (!hydrated) {
    return null;
  }

  if (summary === undefined) {
    if (!summaryError) {
      return null;
    }
    return (
      <section className="reader-chrome border-border-subtle mb-5 border-b pb-3 print:hidden">
        <div className="flex items-center gap-2">
          <p className="text-muted-foreground text-xs">
            {t("errors.actionFailed")}
          </p>
          <Button
            onClick={() => {
              detached(refetchSummary(), "case-law.citations-retry");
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

  const knownCount = (direction: CitationDirection) =>
    knownTotalCitations(summary, direction) ?? "unstated";

  const provisionCount =
    provisions === undefined || provisionsError
      ? null
      : optionalArray(provisions.pages).reduce(
          (count, page) => count + page.items.length,
          0,
        );
  const lastProvisionPage = provisions?.pages.at(-1);
  const provisionCapped = typeof lastProvisionPage?.nextCursor === "string";

  const handleTabClick = (tab: CitationBoxTab) => {
    if (activeTab === tab) {
      setActiveTab(null);
    }
  };

  return (
    <section className="reader-chrome border-border-subtle @container mb-5 border-b pb-3 print:hidden">
      <Tabs
        onValueChange={(value) => {
          setActiveTab(isCitationBoxTab(value) ? value : null);
        }}
        value={activeTab}
      >
        <div className="flex items-center justify-start gap-2">
          <TabsList size="sm">
            <TabsTab
              onClick={() => handleTabClick("incoming")}
              value="incoming"
            >
              <CountLabel
                capped={citationSummaryIsCapped(summary, "incoming")}
                count={knownCount("incoming")}
                format={format.number}
                label={t("caseLaw.viewer.citedBy")}
              />
            </TabsTab>
            <TabsTab
              onClick={() => handleTabClick("outgoing")}
              value="outgoing"
            >
              <CountLabel
                capped={citationSummaryIsCapped(summary, "outgoing")}
                count={knownCount("outgoing")}
                format={format.number}
                label={t("caseLaw.viewer.cites")}
              />
            </TabsTab>
            <TabsTab
              onClick={() => handleTabClick("provisions")}
              value="provisions"
            >
              <CountLabel
                capped={provisionCount !== null && provisionCapped}
                count={provisionCount === 0 ? "unstated" : provisionCount}
                format={format.number}
                label={t("caseLaw.viewer.provisionsCited")}
              />
            </TabsTab>
          </TabsList>
          <div className="hidden shrink-0 items-center @[28rem]:flex">
            <CitationHeader
              compact
              decisionDate={decisionDate}
              decisionId={decisionId}
              target={{
                caseNumber: decision.caseNumber,
                country: decision.country,
                court: decision.court,
                decisionId,
                language: decision.language,
                languageAlternates: decision.languageAlternates,
                slug: decision.slug,
              }}
            />
          </div>
        </div>
        {activeTab === "incoming" && (
          <TabsPanel value="incoming">
            <DecisionCitationList
              decision={decision}
              decisionId={decisionId}
              direction="incoming"
            />
            <LibraryDecisionBacklinksSection decisionId={decisionId} />
          </TabsPanel>
        )}
        {activeTab === "outgoing" && (
          <TabsPanel value="outgoing">
            <DecisionCitationList
              decision={decision}
              decisionId={decisionId}
              direction="outgoing"
            />
          </TabsPanel>
        )}
        {activeTab === "provisions" && (
          <TabsPanel value="provisions">
            <ProvisionsCited
              decisionDate={decisionDate}
              decisionId={decisionId}
              expanded
            />
          </TabsPanel>
        )}
      </Tabs>
    </section>
  );
};
