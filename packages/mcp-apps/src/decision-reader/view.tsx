import { Fragment, useRef, useState, useSyncExternalStore } from "react";
import type { ReactNode } from "react";

import { DirectionProvider } from "@base-ui/react/direction-provider";
import { createFormatter } from "use-intl";

import { parseLegalCitationHttpUrl } from "@stll/api-contract/legal-citation-links";
import { statuteAnchorSchemeFor } from "@stll/api-contract/statute-anchor-schemes";
import { DecisionIdentity } from "@stll/decision-reader/decision-identity";
import {
  BlockRenderer,
  documentTargets,
  ReaderDocumentTargets,
} from "@stll/decision-reader/document-ast-text";
import type { TextAnchor } from "@stll/decision-reader/document-ast-text";
import { PrintedWordingDateLine } from "@stll/decision-reader/printed-wording-date";
import {
  lacksCitedPart,
  printedWordingDates,
} from "@stll/decision-reader/printed-wording-date.logic";
import { PublisherCredit } from "@stll/decision-reader/publisher-credit";
import {
  ReaderPresentationProvider,
  useReaderMessages,
} from "@stll/decision-reader/reader-adapters";
import { ReaderDisclosure } from "@stll/decision-reader/reader-disclosure";
import { SourceLinkPolicyProvider } from "@stll/decision-reader/source-link-policy";
import { GapsAroundLines } from "@stll/decision-reader/text-gap-sentence";
import type { Block } from "@stll/legal-ast/document-ast";
import { readableTextGapKind } from "@stll/legal-ast/inline";
import { paragraphFromPreview } from "@stll/legal-ast/statute-list";
import { Button, ButtonTextRun } from "@stll/ui/button";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { ChevronLeftIcon } from "@stll/ui/icons";
import { containedEventHandler } from "@stll/ui/use-contained-handler";

import { appLocale } from "../shared/locale";
import "../shared/generated/style.css";
import type { ReaderController } from "./controller";
import { readerErrorPresentation } from "./failures";
import { openDecisionAnchor, openProvisionAnchor } from "./link-actions";
import { readerMessages } from "./messages";
import { resolveReaderRange } from "./model";
import type {
  OpenDecision,
  ReaderPager,
  ReaderProvisionPreview,
} from "./model";
import { handleReaderBackShortcut } from "./navigation";

const focusReaderBack = (button: HTMLButtonElement | null) => {
  button?.focus({ preventScroll: true });
};

const anchorsFor = (
  document: ReaderPager,
  host: ReaderController,
  onCitedPart: (words: string | null) => void,
) => {
  const anchors = new Map<string, TextAnchor[]>();
  const add = (pieceId: string, anchor: TextAnchor) => {
    let existing = anchors.get(pieceId);
    if (existing === undefined) {
      existing = [];
      anchors.set(pieceId, existing);
    }
    if (
      existing.some(
        (span) => span.start < anchor.end && anchor.start < span.end,
      )
    ) {
      return;
    }
    existing.push(anchor);
  };
  const linkHost = {
    supportsTools: host.bridge.supportsTools,
    openLink: host.bridge.openLink,
    openDecision: async (decisionId: string) =>
      host.bridge.call({
        name: "open_case_law_decision",
        arguments: { decision_id: decisionId },
      }),
    previewProvision: host.loadPreview,
  };
  for (const anchor of document.citationAnchors) {
    add(anchor.pieceId, {
      key: anchor.citationId,
      start: anchor.start,
      end: anchor.end,
      render: (children: ReactNode): ReactNode =>
        !host.bridge.supportsTools() && anchor.url === null ? (
          children
        ) : (
          <ButtonTextRun
            onClick={() =>
              host.bridge.detached(
                openDecisionAnchor(anchor, linkHost),
                "decisionReader.openCitedDecision",
              )
            }
          >
            {children}
          </ButtonTextRun>
        ),
    });
  }
  for (const anchor of document.provisionAnchors) {
    add(anchor.pieceId, {
      key: `${anchor.provision.document_id}:${anchor.provision.anchor}:${anchor.start}`,
      start: anchor.start,
      end: anchor.end,
      render: (children: ReactNode): ReactNode =>
        !host.bridge.supportsTools() && anchor.url === null ? (
          children
        ) : (
          <ButtonTextRun
            onClick={() => {
              const part = anchor.provision.cited_anchor;
              onCitedPart(
                part !== undefined && typeof children === "string"
                  ? children
                  : (part ?? null),
              );
              host.bridge.detached(
                openProvisionAnchor(anchor, linkHost),
                "decisionReader.previewCitedProvision",
              );
            }}
          >
            {children}
          </ButtonTextRun>
        ),
    });
  }
  return Object.fromEntries(anchors);
};

const McpDecisionMetadata = ({
  metadata,
  host,
  formattingLocale,
  openInStella,
  onBack,
  backLabel,
}: {
  onBack: (() => void) | undefined;
  backLabel: string;
  metadata: ReaderPager["metadata"] | undefined;
  host: ReaderController;
  formattingLocale: ReturnType<typeof appLocale>["formattingLocale"];
  openInStella: string;
}) => {
  const webUrl = metadata?.url;
  const format = createFormatter({ locale: formattingLocale });
  return (
    <>
      {" "}
      <header
        data-slot="reader-header"
        className="mb-4 flex flex-wrap items-center gap-3"
      >
        {onBack !== undefined && (
          <Button
            variant="ghost"
            size="touch"
            onClick={containedEventHandler(onBack)}
            ref={focusReaderBack}
          >
            <DirectionalIcon icon={ChevronLeftIcon} />
            {backLabel}
          </Button>
        )}
        {metadata !== undefined && (
          <DecisionIdentity
            presentation="embedded"
            caseNumber={metadata.caseNumber}
            court={metadata.court}
            courtAbbreviation={metadata.courtAbbreviation}
            courtTier={metadata.courtTier}
          />
        )}
        {webUrl !== null &&
          webUrl !== undefined &&
          parseLegalCitationHttpUrl(webUrl) !== null && (
            <Button
              variant="outline"
              onClick={() =>
                host.bridge.detached(
                  host.bridge.openLink(webUrl),
                  "decisionReader.openDecisionInStella",
                )
              }
            >
              {openInStella}
            </Button>
          )}
      </header>
      {metadata !== undefined && metadata.date !== null && (
        <div className="text-muted-foreground mb-4 flex items-center gap-3 text-sm">
          <time dateTime={metadata.date}>
            {format.dateTime(new Date(metadata.date), {
              dateStyle: "medium",
              timeZone: "UTC",
            })}
          </time>
        </div>
      )}
    </>
  );
};

const McpProvisionPreview = ({
  citedPart,
  preview,
  host,
  openInStella,
}: {
  /** The part cited, in the decision's words; null for a whole provision. */
  citedPart: string | null;
  preview: ReaderProvisionPreview;
  host: ReaderController;
  openInStella: string;
}) => {
  const previewUrl = preview.url;
  const statuteAnchors = statuteAnchorSchemeFor(preview.country);
  const dates = printedWordingDates(preview, preview.windowEnd);
  const { provisionPartTextUnavailable } = useReaderMessages();
  return (
    <aside className="mt-4 space-y-2" lang={preview.language} dir="ltr">
      {previewUrl !== null && (
        <Button
          variant="outline"
          onClick={() =>
            host.bridge.detached(
              host.bridge.openLink(previewUrl),
              "decisionReader.openProvisionInStella",
            )
          }
        >
          {openInStella}
        </Button>
      )}
      {citedPart !== null && lacksCitedPart(preview) && (
        <p className="text-muted-foreground text-xs">
          {provisionPartTextUnavailable(citedPart)}
        </p>
      )}
      <SourceLinkPolicyProvider urls={[]}>
        <GapsAroundLines
          gaps={preview.otherGaps?.map((gap) => ({
            ...gap,
            kind: readableTextGapKind(gap.kind),
          }))}
        />
      </SourceLinkPolicyProvider>
      <ReaderDocumentTargets value={documentTargets(preview.blocks)}>
        {preview.blocks.map((block) => (
          <Fragment key={block.id}>
            <PrintedWordingDateLine date={dates.get(block.id)} />
            {/* The page's publisher is the decision's, not the statute's. */}
            <SourceLinkPolicyProvider urls={[]}>
              <BlockRenderer
                block={paragraphFromPreview({
                  ...block,
                  gaps: block.gaps?.map((gap) => ({
                    ...gap,
                    kind: readableTextGapKind(gap.kind),
                  })),
                })}
                activeMatchIndex={-1}
                rangesByPieceId={{}}
                statuteAnchors={statuteAnchors}
                variant="statute"
                anchorPresentation="embedded"
              />
            </SourceLinkPolicyProvider>
          </Fragment>
        ))}
      </ReaderDocumentTargets>
    </aside>
  );
};

const McpReaderStatus = ({
  state,
  openingStatus,
  bridgeStatus,
  unavailable,
  loading,
}: {
  state: ReturnType<ReaderController["getSnapshot"]>;
  openingStatus: OpenDecision["status"] | undefined;
  bridgeStatus: ReturnType<
    ReaderController["bridge"]["getSnapshot"]
  >["result"]["status"];
  unavailable: string;
  loading: string;
}) => (
  <>
    {" "}
    {state.document?.status === "withheld" && (
      <p role="status">{unavailable}</p>
    )}
    {(state.document?.status === "unavailable" ||
      openingStatus === "unavailable") && <p role="status">{unavailable}</p>}
    {(state.requestStatus === "loading" ||
      bridgeStatus === "idle" ||
      bridgeStatus === "loading") && <p role="status">{loading}</p>}
  </>
);

export const ReaderView = ({
  host,
  onBack,
}: {
  host: ReaderController;
  onBack?: () => void;
}) => {
  const state = useSyncExternalStore(host.subscribe, host.getSnapshot);
  const bridgeState = useSyncExternalStore(
    host.bridge.subscribe,
    host.bridge.getSnapshot,
  );
  const [citedPart, setCitedPart] = useState<string | null>(null);
  const landing = useRef({ key: "", opening: bridgeState.result });
  const { direction, messages, formattingLocale, t } = appLocale(
    bridgeState.context.locale,
  );
  const presentation = readerMessages(bridgeState.context.locale);
  const opened =
    bridgeState.result.status === "ready" ? bridgeState.result.view : undefined;
  const metadata = state.document?.metadata ?? opened?.metadata;
  const anchors =
    state.document === null
      ? undefined
      : anchorsFor(state.document, host, setCitedPart);
  const target = host.range();
  const resolution =
    state.document === null || target === null
      ? null
      : resolveReaderRange(state.document, target);
  const landingIds =
    resolution?.type === "found"
      ? new Set(resolution.anchorIds)
      : new Set<string>();
  const renderBlock = (block: Block) => (
    <BlockRenderer
      key={block.id}
      block={block}
      activeMatchIndex={-1}
      rangesByPieceId={{}}
      anchorsByPieceId={anchors}
      variant="case-law"
      landing={landingIds.has(block.anchorId)}
    />
  );
  const mode = bridgeState.context.displayMode ?? "inline";
  const preview = state.preview;
  const { errorMessage, retryable } = readerErrorPresentation({
    state,
    bridgeState,
    t,
  });
  return (
    <DirectionProvider direction={direction}>
      <ReaderPresentationProvider
        adapters={{
          messages: presentation,
        }}
      >
        <main
          dir={direction}
          data-display-mode={mode}
          className="p-4 sm:p-6"
          ref={(element) => {
            if (element === null || onBack === undefined) {
              return undefined;
            }
            const handleKeyDown = (event: KeyboardEvent) => {
              handleReaderBackShortcut(event, onBack);
            };
            element.addEventListener("keydown", handleKeyDown);
            return () => element.removeEventListener("keydown", handleKeyDown);
          }}
        >
          <McpDecisionMetadata
            onBack={onBack}
            backLabel={presentation["common.back"]}
            metadata={metadata}
            host={host}
            formattingLocale={formattingLocale}
            openInStella={messages.openInStella}
          />
          {(state.requestStatus === "conflict" ||
            state.documentRevision > 0) && (
            <p role="status" className="text-muted-foreground text-sm">
              {presentation["caseLaw.reader.documentUpdated"]}
            </p>
          )}
          {(errorMessage !== null || state.requestStatus === "conflict") && (
            <div
              role={state.requestStatus === "conflict" ? undefined : "alert"}
            >
              {errorMessage !== null && <p>{errorMessage}</p>}
              {retryable && (
                <Button
                  variant="outline"
                  onClick={() =>
                    host.bridge.detached(host.retry(), "decisionReader.retry")
                  }
                >
                  {messages.retry}
                </Button>
              )}
            </div>
          )}
          {state.document?.status === "available" && (
            <article
              data-slot="reader-text-root"
              className="reader-body mx-auto max-w-[var(--reader-measure)]"
              dir="ltr"
              lang={state.document.metadata.language}
              ref={(article) => {
                if (
                  article === null ||
                  resolution?.type !== "found" ||
                  state.document?.status !== "available"
                ) {
                  return;
                }
                const key = `${state.documentRevision}:${state.document.metadata.decisionId}:${resolution.firstAnchorId}`;
                if (
                  landing.current.key === key &&
                  landing.current.opening === bridgeState.result
                ) {
                  return;
                }
                const anchor = article.querySelector(
                  `#${CSS.escape(resolution.firstAnchorId)}`,
                );
                if (anchor !== null) {
                  anchor.scrollIntoView({ block: "center" });
                  landing.current = { opening: bridgeState.result, key };
                }
              }}
            >
              <ReaderDocumentTargets
                value={documentTargets([
                  ...state.document.blocks,
                  ...state.document.editions.flatMap(
                    (edition) => edition.blocks,
                  ),
                ])}
              >
                {state.document.blocks.map(renderBlock)}
                {state.document.editions.map(
                  ({ sourceRowId, blocks }) =>
                    blocks.length > 0 && (
                      <ReaderDisclosure
                        key={sourceRowId}
                        label={[
                          presentation["caseLaw.reader.otherEdition"],
                          sourceRowId.split("-").slice(1).join("_"),
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      >
                        {blocks.map(renderBlock)}
                      </ReaderDisclosure>
                    ),
                )}
              </ReaderDocumentTargets>
            </article>
          )}
          {metadata?.sourceAttribution && (
            <footer className="text-muted-foreground mt-4 text-sm">
              <PublisherCredit
                credit={metadata.sourceAttribution}
                onOpenLicence={(url) =>
                  host.bridge.detached(
                    host.bridge.openLink(url),
                    "decisionReader.openLicence",
                  )
                }
              />
            </footer>
          )}
          <McpReaderStatus
            state={state}
            openingStatus={opened?.status}
            bridgeStatus={bridgeState.result.status}
            unavailable={presentation["caseLaw.viewer.textUnavailable"]}
            loading={messages.loading}
          />
          {state.document?.status === "available" &&
            !state.document.complete &&
            state.requestStatus !== "error" &&
            state.requestStatus !== "conflict" && (
              <Button
                variant="outline"
                disabled={state.requestStatus === "loading"}
                disabledReason={messages.loading}
                onClick={() =>
                  host.bridge.detached(
                    host.loadNext(),
                    "decisionReader.loadNextPage",
                  )
                }
              >
                {messages.next}
              </Button>
            )}
          {preview !== null && (
            <McpProvisionPreview
              citedPart={citedPart}
              preview={preview}
              host={host}
              openInStella={messages.openInStella}
            />
          )}
        </main>
      </ReaderPresentationProvider>
    </DirectionProvider>
  );
};
