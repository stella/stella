import { useRef } from "react";

import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { legislationWindowEnd } from "@stll/api-contract/legislation-expression";
import { statuteDisplayLabel } from "@stll/api-contract/statute-display-label";
import { pickVersionAt } from "@stll/api-contract/statute-version";
import type { AISuggestionPreset } from "@stll/folio-react";
import { parseDocumentAst } from "@stll/legal-ast/document-ast";
import { Button } from "@stll/ui/button";
import { Maximize2Icon } from "@stll/ui/icons";
import { ScrollArea } from "@stll/ui/scroll-area";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import type { ActiveLegalDocument } from "@/components/ai-suggestions/active-legal-document";
import {
  InspectorFindBar,
  useInspectorFind,
} from "@/components/inspector/inspector-find";
import { InspectorTabHeader } from "@/components/inspector/inspector-tab-header";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import type { InspectorViewRenderProps } from "@/components/inspector/view-registry";
import { VIEWER_OVERLAY_BAR_TOP_CLEARANCE } from "@/components/inspector/viewer-overlay-bar";
import { FloatingZoomControls } from "@/components/inspector/zoom-controls";
import { LegalReaderAIChat } from "@/components/legal-reader/legal-reader-ai-chat";
import { LibraryProvisionBacklinksSection } from "@/components/legal-reader/library-backlinks-section";
import { OpenOriginalButton } from "@/components/legal-reader/open-original-button";
import { useWebReaderTextScale as useReaderTextScale } from "@/components/legal-reader/use-web-reader-text-scale";
import Tooltip from "@/components/tooltip";
import type { CitingDecisionRow } from "@/features/statutes/components/provision-citing-decisions";
import {
  ProvisionCitingDecisions,
  useProvisionCitations,
} from "@/features/statutes/components/provision-citing-decisions";
import {
  ProvisionHistory,
  useProvisionHistoryAnchor,
} from "@/features/statutes/components/provision-history";
import type { ProvisionHistoryAnchor } from "@/features/statutes/components/provision-history";
import { ProvisionVersionContext } from "@/features/statutes/components/provision-version-context";
import { ProvisionVersionMenu } from "@/features/statutes/components/provision-version-menu";
import { ProvisionWording } from "@/features/statutes/components/provision-wording";
import { StatuteIneligibleVersionNotice } from "@/features/statutes/components/statute-expression-notice";
import { StatuteStatusDot } from "@/features/statutes/components/statute-validity-indicator";
import type { ProvisionViewPayload } from "@/features/statutes/provision-inspector.logic";
import {
  placeInText,
  wordingToday,
} from "@/features/statutes/provision-reading";
import type { StatuteTextVersion } from "@/features/statutes/provision-reading";
import type { PublicStatuteVersion } from "@/features/statutes/queries/statutes";
import {
  statuteOptions,
  statuteVersionsOptions,
} from "@/features/statutes/queries/statutes";
import { ineligibleExpressionLabelKey } from "@/features/statutes/statute-expression";
import {
  readProvisionCitingSearch,
  updateProvisionCitingSearch,
} from "@/features/statutes/statute-page-search";
import {
  resolveStatuteDisplayStatus,
  resolveStatuteTemporalStatus,
  STATUTE_STATUS_LABEL_KEYS,
} from "@/features/statutes/statute-status";
import { useFormatter } from "@/i18n/formatting-context";
import { optionalArray } from "@/lib/arrays";
import { detached } from "@/lib/detached";
import { AVAILABLE_EVERYWHERE } from "@/lib/platform/requirements.logic";
import { queryView } from "@/lib/query-view.logic";
import { provisionInText } from "@/lib/statutes/provision-link";
import { formatValidityDate } from "@/lib/statutes/statute-format";
import { createStatuteLinkTarget } from "@/lib/statutes/statute-route";
import { useStatuteWindowFormat } from "@/lib/statutes/use-statute-window-format";
import { useQueryViewError } from "@/lib/use-query-view";

import { ProvisionSection } from "./provision-section";

const SUMMARIZE_PRESET_ID = "provision-summarize-case-law";

/**
 * One provision of a statute, in the inspector: its wording first, landed on
 * the cited subdivision; recorded citations, the leading ones first;
 * and the wordings it has had. Questions go to the chat docked at the foot of
 * the pane, which offers a start from the leading decisions' passages.
 */
export const ProvisionInspectorView = ({
  onClose,
  tab,
}: InspectorViewRenderProps<ProvisionViewPayload>) => {
  const t = useTranslations();
  const { payload } = tab;
  const navigate = useNavigate();
  const search = useRouterState({ select: (state) => state.location.search });
  const citingFilters = readProvisionCitingSearch(search);
  const textScale = useReaderTextScale();
  const updateView = useInspectorTabsStore((state) => state.updateView);
  const versionsQuery = useQuery(statuteVersionsOptions(payload.documentId));
  const versionsView = queryView(versionsQuery);
  useQueryViewError(versionsView, "ProvisionInspectorView:query");
  const versions =
    versionsView.type === "items" ? versionsView.items : undefined;
  // Status describes today. A request past the stated limit cannot use
  // today's badge, even when it selects the same consolidation.
  const availableVersions = optionalArray(versions).map((version) => {
    if (version.status !== "current" || payload.wording.type !== "on_day") {
      return version;
    }
    const end = legislationWindowEnd(version);
    return end.type === "stated-until" && payload.wording.day >= end.on
      ? { ...version, status: "unknown" as const }
      : version;
  });
  // The opener's seed stands only until the list arrives: an opener with no
  // reason to read the work's versions carries one.
  const versionCount =
    versions === undefined ? payload.versionCount : availableVersions.length;
  // Every row of one answer was read on the same day.
  const statusDay = availableVersions.at(0)?.statusDay;
  const currentVersion =
    statusDay === undefined
      ? null
      : pickVersionAt(
          availableVersions.filter((version) => {
            const displayStatus = resolveStatuteTemporalStatus({
              status: version.status,
              statusDay,
              validFrom: version.versionValidFrom,
            });
            // The newest wording stays reachable where its status is not proved.
            return displayStatus === "current" || displayStatus === "unknown";
          }),
          statusDay,
        );
  const selectedVersion = availableVersions.find(
    (version) => version.id === payload.documentId,
  );
  // The tab keeps its identity across versions: the reader is still looking
  // at the same provision, in another consolidation's wording.
  const switchVersion = (documentId: string) => {
    const next = availableVersions.find((version) => version.id === documentId);
    if (next === undefined) {
      return;
    }
    const nextPayload: ProvisionViewPayload = {
      ...payload,
      documentId: next.id,
      versionCount: availableVersions.length,
      versionValidFrom: next.versionValidFrom,
      // Another consolidation does not print the wording picked in this one.
      wording:
        payload.wording.type === "printed"
          ? wordingToday(next)
          : payload.wording,
    };
    updateView({ id: tab.id, label: tab.label, payload: nextPayload });
  };
  // The act's page at this consolidation, where the reader's own text and its
  // comparison live.
  const statuteTarget = createStatuteLinkTarget({
    country: selectedVersion?.country ?? payload.jurisdiction,
    documentId: payload.documentId,
    eli: selectedVersion?.eli ?? null,
    slug: selectedVersion?.slug ?? null,
    versionValidFrom: selectedVersion?.versionValidFrom ?? null,
  });
  // Comparing sets this provision's wording in another version beside the
  // one on screen, in the comparison the act's page already draws.
  const openComparison = (versionValidFrom: string) => {
    detached(
      navigate({
        ...statuteTarget,
        search: { compare: versionValidFrom, provision: payload.anchorId },
      }),
      "statutes.provision-compare",
    );
  };
  const openWordingComparison = useOpenWordingComparison(payload.anchorId);
  const { anchor: historyAnchor } = useProvisionHistoryAnchor({
    anchorId: payload.anchorId,
    documentId: payload.documentId,
  });
  const citations = useProvisionCitations(payload);
  // The list owns retry. Ask can start without passages until that read succeeds.
  const summarizePreset = useProvisionSummaryPreset({
    passages: optionalArray(citations.leadingQuery.data),
    selectedVersion,
    payload,
  });
  const panelRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  // The wording's own query, read here only for whether there is text to
  // search yet; the fetch is the one `ProvisionWording` already makes.
  const { data: statute, isSuccess: wordingReady } = useQuery(
    statuteOptions(payload.documentId),
  );
  // Cmd/Ctrl+F belongs to the provision in front of the reader rather than to
  // the results table behind it.
  const find = useInspectorFind({
    contentRef,
    enabled: wordingReady,
    highlightKey: tab.id,
    panelRef,
  });
  // The chat is bound to the consolidation the provision belongs to: the send
  // endpoint selects provisions from the act, and the tab's own payload names
  // both. The act is the same document the full reader binds, so a question
  // asked here and one asked there are one conversation.
  const activeLegal = {
    type: "statute",
    documentId: payload.documentId,
    title: payload.statuteTitle,
  } as const satisfies ActiveLegalDocument;
  // Opened from a decision that applied this very consolidation, the pane
  // says so: the version is the decision's, not merely the one picked.
  const appliedInDecision =
    payload.decisionContext !== undefined &&
    payload.decisionContext.appliedDocumentId === payload.documentId;

  return (
    <div
      className="bg-background flex min-h-0 flex-1 flex-col overflow-hidden"
      ref={panelRef}
    >
      <InspectorTabHeader
        actions={[
          ...(selectedVersion === undefined
            ? []
            : [
                {
                  id: "open-original",
                  requires: AVAILABLE_EVERYWHERE,
                  render: () => (
                    <OpenOriginalButton
                      href={
                        selectedVersion.documentUrl ?? selectedVersion.sourceUrl
                      }
                      size="icon-xs"
                    />
                  ),
                },
              ]),
          {
            id: "show-in-text",
            requires: AVAILABLE_EVERYWHERE,
            render: () => (
              <Tooltip
                content={t("statutes.showInText")}
                render={
                  <Button
                    aria-label={t("statutes.showInText")}
                    render={
                      <Link
                        {...provisionLocation(payload, statute)}
                        {...statuteTarget}
                      />
                    }
                    size="icon-xs"
                    variant="ghost"
                  />
                }
              >
                <Maximize2Icon className="size-3.5" />
              </Tooltip>
            ),
          },
        ]}
        label={
          statute === undefined
            ? tab.label
            : `${payload.provisionLabel} ${statuteDisplayLabel(statute).text}`
        }
        onClose={onClose}
      />
      <InspectorFindBar find={find} />
      <LegalReaderAIChat
        activeLegal={activeLegal}
        aiMode="enabled"
        className="min-h-0 flex-1"
        presets={[summarizePreset]}
      >
        <ScrollArea axis="vertical" className="h-full">
          {/* The gutter and the trailing room the composer needs belong to the
              column; the text root inside it carries the reader's own scale. */}
          <div data-slot="reader-document-column">
            {/* The floating bar owns the top row, so the wording starts below
                it rather than under the version and the zoom controls. */}
            <div
              className={cn(
                "flex flex-col gap-6 pb-4",
                VIEWER_OVERLAY_BAR_TOP_CLEARANCE,
              )}
              ref={contentRef}
              {...textScale.rootProps}
            >
              {appliedInDecision && selectedVersion !== undefined && (
                <ProvisionVersionContext
                  currentVersionId={
                    currentVersion !== null &&
                    legislationWindowEnd(currentVersion).type ===
                      "stated-until" &&
                    currentVersion.status !== "current"
                      ? undefined
                      : currentVersion?.id
                  }
                  decisionContext={payload.decisionContext}
                  documentId={payload.documentId}
                  expression={selectedVersion}
                  onVersionChange={switchVersion}
                  status={selectedVersion.status}
                  statusDay={selectedVersion.statusDay}
                  validFrom={selectedVersion.versionValidFrom}
                  validTo={selectedVersion.versionValidTo}
                />
              )}

              {/* Read off the wording's own record, so the notice stands with
                  the text whether or not the version list has arrived. */}
              {statute?.expressionKind === "promulgated" && (
                <StatuteIneligibleVersionNotice version={statute} />
              )}

              <ProvisionWording
                anchorId={payload.anchorId}
                documentId={payload.documentId}
                highlightAnchorId={payload.highlightAnchorId}
                wording={payload.wording}
              />

              <ProvisionCitingDecisions
                citations={citations}
                currentVersionValidFrom={
                  selectedVersion?.versionValidFrom ?? payload.versionValidFrom
                }
                filters={citingFilters}
                onFiltersChange={(filters) => {
                  detached(
                    navigate({
                      to: ".",
                      search: (previous) =>
                        updateProvisionCitingSearch(previous, filters),
                      replace: true,
                    }),
                    "statutes.citing-decisions-filters",
                  );
                }}
              />

              <LibraryProvisionBacklinksSection
                anchor={payload.anchorId}
                eli={payload.eli}
                jurisdiction={payload.jurisdiction}
              />

              {versionCount > 1 && (
                <ProvisionSection title={t("common.history")}>
                  <ProvisionHistory
                    anchorId={payload.anchorId}
                    documentId={payload.documentId}
                  />
                </ProvisionSection>
              )}
            </div>
          </div>
        </ScrollArea>
        {/* One row, the way the act's own reader carries its path: which
            version is on screen and the others to open or compare, then the
            zoom. */}
        <FloatingZoomControls
          atMax={textScale.atMax}
          atMin={textScale.atMin}
          className="start-2 min-w-0 justify-between text-xs"
          level={textScale.level}
          onReset={textScale.reset}
          onZoom={textScale.zoom}
        >
          <ProvisionVersionBar
            historyAnchor={historyAnchor}
            onCompare={openComparison}
            onCompareWording={openWordingComparison}
            onVersionChange={switchVersion}
            selectedVersion={selectedVersion}
            versions={availableVersions}
          />
        </FloatingZoomControls>
      </LegalReaderAIChat>
    </div>
  );
};

/** Where the act's page opens the wording on screen. */
const provisionLocation = (
  { anchorId, highlightAnchorId, wording }: ProvisionViewPayload,
  statute: (StatuteTextVersion & { documentAst: unknown }) | undefined,
) => {
  const ast =
    statute === undefined ? null : parseDocumentAst(statute.documentAst);
  return provisionInText(
    statute === undefined || ast === null
      ? {
          anchorId:
            wording.type === "printed"
              ? wording.anchorId
              : (highlightAnchorId ?? anchorId),
          wordingDay: undefined,
        }
      : {
          wordingDay: undefined,
          ...placeInText({
            anchorId,
            highlightAnchorId,
            blocks: ast.blocks,
            version: statute,
            wording,
          }),
        },
  );
};

/**
 * Opens one wording against the one before it: the act's page at a version
 * that carries it, beside the version just before the wording changed.
 */
const useOpenWordingComparison = (provision: string) => {
  const navigate = useNavigate();
  return (base: PublicStatuteVersion, previous: PublicStatuteVersion) => {
    if (previous.versionValidFrom === null) {
      return;
    }
    detached(
      navigate({
        ...createStatuteLinkTarget({
          country: base.country,
          documentId: base.id,
          eli: base.eli,
          slug: base.slug,
          versionValidFrom: base.versionValidFrom,
        }),
        search: { compare: previous.versionValidFrom, provision },
      }),
      "statutes.provision-compare-wording",
    );
  };
};

/**
 * The consolidation on screen as one control: its status as a dot, its
 * window as the menu that opens another version or sets one beside it.
 */
const ProvisionVersionBar = ({
  historyAnchor,
  onCompare,
  onCompareWording,
  onVersionChange,
  selectedVersion,
  versions,
}: {
  historyAnchor: ProvisionHistoryAnchor;
  onCompare: (versionValidFrom: string) => void;
  onCompareWording: (
    base: PublicStatuteVersion,
    previous: PublicStatuteVersion,
  ) => void;
  onVersionChange: (documentId: string) => void;
  selectedVersion: PublicStatuteVersion | undefined;
  versions: readonly PublicStatuteVersion[];
}) => {
  const t = useTranslations();
  const { versionRange } = useStatuteWindowFormat();
  if (selectedVersion === undefined) {
    return <span className="min-w-0 flex-1" />;
  }
  const ineligibleLabel = ineligibleExpressionLabelKey(selectedVersion);
  const end = legislationWindowEnd(selectedVersion);
  const displayStatus = resolveStatuteDisplayStatus({
    end,
    status: selectedVersion.status,
    statusDay: selectedVersion.statusDay,
    validFrom: selectedVersion.versionValidFrom,
  });
  let statusLabel: string = selectedVersion.status;
  if (ineligibleLabel !== null) {
    statusLabel = t(ineligibleLabel);
  } else if (displayStatus !== null) {
    statusLabel = t(STATUTE_STATUS_LABEL_KEYS[displayStatus]);
  }
  const range = versionRange(selectedVersion, {
    validFrom: selectedVersion.versionValidFrom,
    end,
  });

  return (
    <span className="flex min-w-0 flex-1 items-center gap-1.5 ps-2">
      <Tooltip
        content={statusLabel}
        render={
          <span
            aria-label={statusLabel}
            className="flex shrink-0 items-center"
            role="img"
          />
        }
      >
        <StatuteStatusDot
          end={end}
          expression={selectedVersion}
          status={selectedVersion.status}
          statusDay={selectedVersion.statusDay}
          validFrom={selectedVersion.versionValidFrom}
        />
      </Tooltip>
      {versions.length > 1 ? (
        <ProvisionVersionMenu
          currentVersionId={selectedVersion.id}
          historyAnchor={historyAnchor}
          onCompare={onCompare}
          onCompareWording={onCompareWording}
          onVersionChange={onVersionChange}
          versions={versions}
        />
      ) : (
        <TruncatedText className="text-muted-foreground tabular-nums">
          {ineligibleLabel === null
            ? range
            : t("statutes.statedWindow", { range })}
        </TruncatedText>
      )}
    </span>
  );
};

/**
 * The start the chat offers for this provision: how courts apply it, asked
 * from the passages of its leading decisions so the answer begins with what
 * the courts said and the case-law tools are reached for the rest. The
 * prompt names the provision, which is what those tools look it up by.
 */
const useProvisionSummaryPreset = ({
  selectedVersion,
  passages,
  payload,
}: {
  selectedVersion: PublicStatuteVersion | undefined;
  passages: readonly CitingDecisionRow[];
  payload: ProvisionViewPayload;
}): AISuggestionPreset => {
  const t = useTranslations();
  const format = useFormatter();
  const validFrom =
    selectedVersion !== undefined &&
    legislationWindowEnd(selectedVersion).type === "stated-until"
      ? null
      : formatValidityDate(payload.versionValidFrom, format);
  const subject =
    validFrom === null
      ? t("statutes.provisionPromptSubjectUndated", {
          eli: payload.eli,
          provision: payload.provisionLabel,
          statute: payload.statuteTitle,
        })
      : t("statutes.provisionPromptSubject", {
          date: validFrom,
          eli: payload.eli,
          provision: payload.provisionLabel,
          statute: payload.statuteTitle,
        });
  const passageLines = passages.flatMap((passage) => {
    if (passage.sentenceText === null) {
      return [];
    }
    const decided = formatValidityDate(passage.decisionDate, format);
    const source =
      decided === null
        ? `${passage.caseNumber} (${passage.court})`
        : `${passage.caseNumber} (${passage.court}, ${decided})`;
    return [`- ${source}: ${passage.sentenceText}`];
  });
  const context =
    passageLines.length === 0
      ? ""
      : t("statutes.provisionAskContextPrompt", {
          passages: passageLines.join("\n"),
        });
  return {
    id: SUMMARIZE_PRESET_ID,
    label: t("statutes.provisionAskSummarize"),
    prompt: `${t("statutes.provisionAskSummarizePrompt", { subject })}${context}`,
  };
};
