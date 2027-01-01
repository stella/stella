import { useRef } from "react";
import type { MouseEvent } from "react";

import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { statuteAnchorSchemeFor } from "@stll/api-contract/statute-anchor-schemes";
import { statuteDisplayLabel } from "@stll/api-contract/statute-display-label";
import { isPlainPrimaryClick } from "@stll/decision-reader/citation-click";
import { parseDocumentAst } from "@stll/legal-ast/document-ast";
import { Button } from "@stll/ui/button";
import { Maximize2Icon } from "@stll/ui/icons";
import { ScrollArea } from "@stll/ui/scroll-area";
import { Skeleton } from "@stll/ui/skeleton";
import { cn } from "@stll/ui/utils";

import type { ActiveLegalDocument } from "@/components/ai-suggestions/active-legal-document";
import {
  InspectorFindBar,
  useInspectorFind,
} from "@/components/inspector/inspector-find";
import { InspectorTabHeader } from "@/components/inspector/inspector-tab-header";
import type { InspectorViewRenderProps } from "@/components/inspector/view-registry";
import { LegalReaderAIChat } from "@/components/legal-reader/legal-reader-ai-chat";
import { LegalReaderControls } from "@/components/legal-reader/legal-reader-controls";
import {
  LEGAL_READER_CONTENT_CLEARANCE_CLASS_NAME,
  LEGAL_READER_LAYOUT_CLASS_NAME,
} from "@/components/legal-reader/legal-reader-controls.pending";
import { OpenOriginalButton } from "@/components/legal-reader/open-original-button";
import { useReaderElement } from "@/components/legal-reader/use-reader-element";
import { useWebReaderTextScale as useReaderTextScale } from "@/components/legal-reader/use-web-reader-text-scale";
import Tooltip from "@/components/tooltip";
import { StatuteIneligibleVersionNotice } from "@/features/statutes/components/statute-expression-notice";
import { StatuteReaderBody } from "@/features/statutes/components/statute-reader-body";
import {
  versionAnchors,
  wordingToday,
} from "@/features/statutes/provision-reading";
import {
  statuteOptions,
  statuteVersionsOptions,
} from "@/features/statutes/queries/statutes";
import type { StatuteViewPayload } from "@/features/statutes/statute-inspector.logic";
import {
  prepareStatuteReader,
  statuteLandingAnchorIds,
} from "@/features/statutes/statute-reader-blocks";
import { optionalArray } from "@/lib/arrays";
import { detached } from "@/lib/detached";
import {
  AVAILABLE_EVERYWHERE,
  REQUIREMENT,
} from "@/lib/platform/requirements.logic";
import { queryView } from "@/lib/query-view.logic";
import { createStatuteLinkTarget } from "@/lib/statutes/statute-route";
import { useQueryViewError } from "@/lib/use-query-view";

/**
 * The act a decision cites, beside the decision: the consolidation that
 * applied, read whole, with its provisions carrying the same details action
 * and the same marks they carry on the act's own page.
 */
export const StatuteInspectorView = ({
  onClose,
  onMoveToMain,
  tab,
}: InspectorViewRenderProps<StatuteViewPayload>) => {
  const t = useTranslations();
  const { payload } = tab;
  const textScale = useReaderTextScale();
  const {
    data: statute,
    isError,
    isPending,
    refetch,
  } = useQuery(statuteOptions(payload.documentId));
  // A provision opened from a heading offers its drafting history only where
  // the work has more than one consolidation, and the count is what says so.
  const versionsQuery = useQuery(statuteVersionsOptions(payload.documentId));
  const versionsView = queryView(versionsQuery);
  useQueryViewError(versionsView, "StatuteInspectorView:query");
  const versions =
    versionsView.type === "items" ? versionsView.items : undefined;
  const versionCount = Math.max(optionalArray(versions).length, 1);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const {
    readerRef: contentRef,
    element: contentElement,
    attach: attachContent,
  } = useReaderElement<HTMLDivElement>();
  const { element: viewportElement, attach: attachViewport } =
    useReaderElement<HTMLDivElement>();
  // Cmd/Ctrl+F belongs to the act in front of the reader rather than to the
  // decision behind it, for as long as there is wording to search.
  const find = useInspectorFind({
    contentRef,
    enabled: statute !== undefined,
    highlightKey: tab.id,
    initialQuery: payload.searchQuery,
    panelRef,
  });
  const ast = parseDocumentAst(statute?.documentAst);
  const preparedReader = prepareStatuteReader({
    blocks: ast === null ? [] : ast.blocks,
    statuteTitle: statute?.title ?? payload.statuteTitle,
  });
  const landingAnchorIds = statuteLandingAnchorIds(
    {
      blocks: preparedReader.blocks,
      scheme: statuteAnchorSchemeFor(payload.country),
    },
    payload,
    versionAnchors({
      blocks: preparedReader.blocks,
      version: statute ?? {
        country: payload.country,
        versionValidFrom: null,
        versionValidTo: null,
        windowDispositionBasis: null,
      },
      wording:
        payload.wordingDay === undefined
          ? wordingToday(payload.country)
          : { type: "on_day", day: payload.wordingDay },
    }),
  );
  // The chat is bound to the consolidation the tab holds, which is the
  // document the full reader binds: a question asked here and one asked there
  // are one conversation.
  const activeLegal = {
    type: "statute",
    documentId: payload.documentId,
    title:
      statute === undefined
        ? payload.statuteTitle
        : statuteDisplayLabel(statute).text,
  } as const satisfies ActiveLegalDocument;

  return (
    <div
      // The pane is resizable down to 320px and nothing inside it may widen
      // it: `min-w-0` lets this column shrink past its content's intrinsic
      // width, and the clip is the backstop for a child that still refuses.
      className={cn(
        LEGAL_READER_LAYOUT_CLASS_NAME,
        "bg-background flex min-h-0 min-w-0 flex-1 flex-col overflow-x-clip overflow-y-hidden",
      )}
      ref={panelRef}
    >
      <InspectorTabHeader
        actions={[
          ...(statute === undefined
            ? []
            : [
                {
                  id: "open-original",
                  requires: AVAILABLE_EVERYWHERE,
                  render: () => (
                    <OpenOriginalButton
                      href={statute.documentUrl ?? statute.sourceUrl}
                      size="icon-xs"
                    />
                  ),
                },
              ]),
          {
            id: "move-to-main",
            requires: [REQUIREMENT.sidePanel],
            // The wording moves to the page, so the tab that held it goes.
            render: () => (
              <StatuteMainViewAction
                onMoveToMain={onMoveToMain}
                payload={payload}
                searchQuery={find.findQuery}
              />
            ),
          },
        ]}
        label={
          statute === undefined ? tab.label : statuteDisplayLabel(statute).text
        }
        onClose={onClose}
      />
      <InspectorFindBar find={find} />
      <LegalReaderAIChat
        activeLegal={activeLegal}
        aiMode="enabled"
        className="min-h-0 flex-1"
      >
        <ScrollArea
          axis="vertical"
          className="h-full"
          viewportRef={attachViewport}
        >
          {/* The gutter and the room the composer needs belong to the column;
              the text root inside it carries the reader's own scale. */}
          <div data-slot="reader-document-column">
            {/* The floating bar owns the top corner, so the act's masthead
                starts below it rather than under the zoom controls. */}
            <div
              className={cn(
                "flex flex-col gap-4 pb-4",
                LEGAL_READER_CONTENT_CLEARANCE_CLASS_NAME,
              )}
              ref={attachContent}
              {...textScale.rootProps}
            >
              {isPending && <StatuteInspectorLoader />}
              {isError && (
                <div className="reader-chrome flex flex-col items-start gap-2">
                  <p className="text-muted-foreground text-xs">
                    {t("errors.actionFailed")}
                  </p>
                  <Button
                    onClick={() => {
                      detached(refetch(), "statutes.inspector-retry");
                    }}
                    size="sm"
                    variant="ghost"
                  >
                    {t("common.retry")}
                  </Button>
                </div>
              )}
              {statute !== undefined && (
                <>
                  {statute.expressionKind === "promulgated" && (
                    <StatuteIneligibleVersionNotice version={statute} />
                  )}
                  <StatuteReaderBody
                    blocks={preparedReader.blocks}
                    landingAnchorIds={landingAnchorIds}
                    masthead={preparedReader.masthead}
                    scrollContainerRef={contentRef}
                    statute={statute}
                    versionCount={versionCount}
                  />
                </>
              )}
            </div>
          </div>
        </ScrollArea>
        <LegalReaderControls
          textScale={textScale}
          blocks={preparedReader.blocks}
          documentKind="law"
          content={contentElement}
          viewport={viewportElement}
          key={payload.documentId}
        />
      </LegalReaderAIChat>
    </div>
  );
};

/**
 * Read the whole act: the maximize a decision tab carries, on a statute. A
 * tab opened at a passage keeps it: the page lands on the same block. A
 * modified click stays native and opens the act in a browser tab, leaving the
 * pane as it is.
 */
const StatuteMainViewAction = ({
  onMoveToMain,
  payload,
  searchQuery,
}: {
  searchQuery: string;
  onMoveToMain: () => void;
  payload: StatuteViewPayload;
}) => {
  const t = useTranslations();
  const label = t("inspector.moveToMain");
  const onNavigate = (event: MouseEvent<HTMLAnchorElement>) => {
    if (!isPlainPrimaryClick(event)) {
      return;
    }
    onMoveToMain();
  };

  return (
    <Tooltip
      content={label}
      render={
        <Button
          aria-label={label}
          render={
            <Link
              onClick={onNavigate}
              search={{
                q: searchQuery || undefined,
                wordingDay: payload.wordingDay,
              }}
              {...(payload.anchorId === undefined
                ? {}
                : { hash: payload.anchorId })}
              {...createStatuteLinkTarget({
                country: payload.country,
                documentId: payload.documentId,
                eli: payload.eli,
                slug: payload.slug,
                versionValidFrom: payload.versionValidFrom,
              })}
            />
          }
          size="icon-xs"
          variant="ghost"
        />
      }
    >
      <Maximize2Icon className="size-3.5" />
    </Tooltip>
  );
};

const StatuteInspectorLoader = () => (
  <div className="flex flex-col gap-4">
    <Skeleton className="mx-auto h-5 w-40" />
    <Skeleton className="mx-auto h-3 w-28" />
    <Skeleton className="h-3 w-full" />
    <Skeleton className="h-3 w-11/12" />
    <Skeleton className="h-3 w-full" />
  </div>
);
