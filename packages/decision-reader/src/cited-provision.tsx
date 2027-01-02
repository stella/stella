import { Fragment, useId, useState } from "react";
import type { MouseEventHandler, ReactNode } from "react";

import { panic } from "better-result";

import { statuteAnchorSchemeFor } from "@stll/api-contract/statute-anchor-schemes";
import type { StatuteAnchorScheme } from "@stll/legal-ast/statute-anchor-scheme";
import { paragraphFromPreview } from "@stll/legal-ast/statute-list";
import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { ChevronRightIcon } from "@stll/ui/icons";
import { LEGAL_TEXT_CLASS_NAME } from "@stll/ui/prose";
import { ScrollArea } from "@stll/ui/scroll-area";
import { Skeleton } from "@stll/ui/skeleton";
import { cn } from "@stll/ui/utils";

import { LEGAL_CITATION_LINK_CLASS_NAME } from "./citation-link";
import {
  BlockRenderer,
  documentTargets,
  ReaderDocumentTargets,
} from "./document-ast-text";
import { PrintedWordingDateLine } from "./printed-wording-date";
import { wordingFromLabel } from "./printed-wording-date.logic";
import type { PrintedWordingDate } from "./printed-wording-date.logic";
import {
  fullProvisionOutcome,
  informativeProvisionTrail,
  PROVISION_CARD_SCOPE,
  PROVISION_WORDING_EMPHASIS,
  provisionCardLabels,
  provisionCardPassage,
  provisionCardScope,
  provisionWordingRuns,
} from "./provision-card.logic";
import type {
  CitedWording,
  FullProvisionOutcome,
  FullProvisionRead,
  ProvisionCardPassage,
  ProvisionWordingRun,
} from "./provision-card.logic";
import { useReaderAdapters, useReaderMessages } from "./reader-adapters";
import { ReaderInsetBox } from "./reader-inset-box";
import type {
  CitedProvisionTarget,
  ProvisionPreviewData,
} from "./reader-types";
import {
  PEEK_ACTION_PRESENCE,
  ReferencePeek,
  ReferencePeekHeader,
  usePeekActionItems,
} from "./reference-peek";
import type { PeekActionPresence, PeekMetaPart } from "./reference-peek";
import type { ReferencePeekTarget } from "./reference-peek.logic";
import { SourceLinkPolicyProvider } from "./source-link-policy";
import { GapsAroundLines } from "./text-gap-sentence";

/** The card a revealed header action belongs to (`PEEK_ACTION_PRESENCE`). */
const PROVISION_CARD_GROUP = "group/provision-card";

type ProvisionCardHeaderProps = {
  /** Whether the actions wait for their card to be pointed at or focused. */
  actionPresence: PeekActionPresence;
  /** What the card is about, e.g. `§ 226 odst. 1`; never shortened. */
  label: string;
  provision: CitedProvisionTarget;
};

/** A provision's actions: the side panel, its act's page, no publisher copy. */
const useProvisionPeekTarget = (
  provision: CitedProvisionTarget,
): ReferencePeekTarget => {
  const { openProvision, provisionPageLink } = useReaderAdapters();
  return {
    kind: "provision",
    actions: {
      openInSidePanel: () => openProvision(provision.payload),
      openInStella: provisionPageLink(provision),
      openOriginal: null,
    },
  };
};

/** The provision's facts after its label: the act, then the wording's date. */
const useProvisionHeaderMeta = ({
  payload: provision,
  windowEnd,
}: CitedProvisionTarget): PeekMetaPart[] => {
  const messages = useReaderMessages();
  const actText = messages.provisionActText(provision);
  return [
    ...(actText === "" ? [] : [{ part: "act", text: actText }]),
    {
      part: "date",
      text: wordingFromLabel(messages, provision.versionValidFrom, windowEnd),
    },
  ];
};

/**
 * The header every cited-provision card draws, inline under a paragraph and
 * in the margin: the peek header the citation's own peek draws, naming the
 * provision, the act by number and title and the dates of the quoted
 * wording, with the provision's actions.
 */
export const ProvisionCardHeader = ({
  actionPresence,
  label,
  provision,
}: ProvisionCardHeaderProps) => (
  <ReferencePeekHeader
    actionPresence={actionPresence}
    actions={usePeekActionItems(useProvisionPeekTarget(provision))}
    kind="provision"
    meta={useProvisionHeaderMeta(provision)}
    primary={label}
  />
);

/**
 * Hides a one-line row whose text does not fit on its line, rather than
 * wrapping it or cutting it off mid-word, and shows it again once the line
 * is wide enough. A callback ref, so the observer lives exactly as long as
 * the row.
 */
const hideWhenClipped = (line: HTMLElement | null) => {
  if (line === null) {
    return undefined;
  }
  const fit = () => {
    line.toggleAttribute("data-clipped", line.scrollWidth > line.clientWidth);
  };
  fit();
  const observer = new ResizeObserver(fit);
  observer.observe(line);
  return () => {
    observer.disconnect();
  };
};

/**
 * Where the provision sits (part › chapter › …), on one muted line when it
 * fits there and not at all otherwise: a reader placing a provision needs
 * the whole trail or none of it.
 */
const ProvisionTrailLine = ({
  language,
  trail,
}: {
  language: string | undefined;
  trail: readonly string[];
}) =>
  trail.length === 0 ? null : (
    <span
      className="reader-chrome text-muted-foreground block overflow-hidden text-xs whitespace-nowrap data-clipped:invisible data-clipped:h-0"
      data-slot="provision-card-trail"
      lang={language}
      ref={hideWhenClipped}
    >
      <BidiText as="span">{trail.join(" › ")}</BidiText>
    </span>
  );

const ProvisionWordingSkeleton = () => (
  <span className="flex flex-col gap-1.5" data-slot="provision-card-pending">
    <Skeleton className="h-3 w-full" />
    <Skeleton className="h-3 w-5/6" />
  </span>
);

const ProvisionTextUnavailable = ({
  scope = "cited",
}: {
  scope?: "cited" | "full";
}) => {
  const messages = useReaderMessages();
  return (
    <span
      className="reader-chrome text-muted-foreground text-xs"
      data-slot={
        scope === "full"
          ? "provision-card-full-unavailable"
          : "provision-card-unavailable"
      }
    >
      {messages["statutes.provisionTextUnavailable"]}
    </span>
  );
};

type ProvisionCardPlacement = "gutter" | "inline";

/** The type size of the analysis notes in the margin. */
const GUTTER_NOTE_TYPE =
  "text-[calc(0.75rem*var(--reader-text-scale))] leading-snug";

/**
 * How the wording reads where the card sits: under a paragraph or in a hover
 * card it is quoted text, in the margin it is one more note and reads like
 * the analysis notes beside it.
 */
const WORDING_TYPE = {
  gutter: cn("reader-chrome text-foreground-placeholder", GUTTER_NOTE_TYPE),
  inline: "reader-body text-foreground text-sm leading-relaxed",
} as const satisfies Record<ProvisionCardPlacement, string>;

/**
 * How much of the passage a card draws: all of it, or, in a folded margin
 * card, its first block alone, so the glimpse ends at the end of a unit of
 * the provision rather than cutting into the first item under it.
 */
type ProvisionWordingExtent = "all" | "glimpse";

/** A quoted provision carries no search of its own. */
const NO_RANGES = {};
const NO_ACTIVE_MATCH = -1;

const WORDING_RUN_CLASS = {
  [PROVISION_WORDING_EMPHASIS.cited]: "border-primary/50 border-s-[3px] ps-2.5",
  [PROVISION_WORDING_EMPHASIS.plain]: undefined,
} as const satisfies Record<
  ProvisionWordingRun["emphasis"],
  string | undefined
>;

/** A preview names no address of its act's own publisher. */
const NO_STATUTE_URLS: readonly string[] = [];

type ProvisionWordingProps = {
  blocks: ProvisionPreviewData["blocks"];
  gapsAround: Extract<ProvisionCardPassage, { type: "passage" }>["gapsAround"];
  /** Blocks a citation of a part names, marked beside the rest. */
  cited: ReadonlySet<string>;
  dates: ReadonlyMap<string, PrintedWordingDate>;
  extent: ProvisionWordingExtent;
  language: string | null;
  placement: ProvisionCardPlacement;
  /** The cited statute's publisher scheme, which its anchors nest lists in. */
  statuteAnchors: StatuteAnchorScheme;
};

/**
 * Wording of the cited provision, typeset for where the card sits and set
 * by the statute reader's own paragraph renderer, so a quoted paragraph and
 * its letters nest and hang exactly as they do in the statute.
 */
const ProvisionWording = ({
  blocks,
  cited,
  dates,
  extent,
  gapsAround,
  language,
  placement,
  statuteAnchors,
}: ProvisionWordingProps) => (
  <div
    className={cn(
      LEGAL_TEXT_CLASS_NAME,
      "reader-quote flex flex-col gap-[var(--reader-paragraph-gap)] text-pretty",
      WORDING_TYPE[placement],
    )}
    data-slot="provision-card-wording"
    lang={language ?? undefined}
  >
    <SourceLinkPolicyProvider urls={NO_STATUTE_URLS}>
      <GapsAroundLines gaps={gapsAround} />
    </SourceLinkPolicyProvider>
    <ReaderDocumentTargets value={documentTargets(blocks)}>
      {provisionWordingRuns(
        extent === "glimpse" ? blocks.slice(0, 1) : blocks,
        cited,
      ).map((run) => (
        <div
          className={WORDING_RUN_CLASS[run.emphasis]}
          data-cited={
            run.emphasis === PROVISION_WORDING_EMPHASIS.cited ? "" : undefined
          }
          data-slot="provision-card-quote"
          key={run.blocks.at(0)?.id}
        >
          {run.blocks.map((block) => (
            <Fragment key={block.id}>
              <PrintedWordingDateLine date={dates.get(block.id)} />
              {/* The page's publisher is the decision's, not the statute's. */}
              <SourceLinkPolicyProvider urls={NO_STATUTE_URLS}>
                <BlockRenderer
                  activeMatchIndex={NO_ACTIVE_MATCH}
                  anchorPresentation="quoted"
                  block={paragraphFromPreview(block)}
                  rangesByPieceId={NO_RANGES}
                  statuteAnchors={statuteAnchors}
                  variant="statute"
                />
              </SourceLinkPolicyProvider>
            </Fragment>
          ))}
        </div>
      ))}
    </ReaderDocumentTargets>
  </div>
);

const PassageBody = ({
  extent = "all",
  passage,
  placement = "inline",
  statuteAnchors,
}: {
  extent?: ProvisionWordingExtent;
  passage: ProvisionCardPassage;
  placement?: ProvisionCardPlacement;
  statuteAnchors: StatuteAnchorScheme;
}) => {
  const messages = useReaderMessages();
  switch (passage.type) {
    case "pending":
      return <ProvisionWordingSkeleton />;
    case "passage":
      return passage.blocks.length === 0 ? (
        <ProvisionTextUnavailable />
      ) : (
        <>
          <ProvisionWording
            blocks={passage.blocks}
            cited={passage.cited}
            dates={passage.dates}
            extent={extent}
            gapsAround={passage.gapsAround}
            language={passage.language}
            placement={placement}
            statuteAnchors={statuteAnchors}
          />
          {passage.unavailable.map((provisionLabel) => (
            <span
              className="reader-chrome text-muted-foreground block text-xs"
              data-slot="provision-card-unavailable-part"
              key={provisionLabel}
            >
              <BidiText>
                {messages.provisionPartTextUnavailable(provisionLabel)}
              </BidiText>
            </span>
          ))}
        </>
      );
    default:
      passage satisfies never;
      return panic("Unhandled provision card passage");
  }
};

/** Where the provision sits, minus what its label already says. */
const provisionTrail = ({
  label,
  passage,
  wording,
}: {
  label: string;
  passage: ProvisionCardPassage;
  wording: ProvisionPreviewData | null | undefined;
}) =>
  passage.type === "pending" || wording === null || wording === undefined
    ? []
    : informativeProvisionTrail({
        label,
        places: wording.headings.map(({ text }) => text),
      });

export type { FullProvisionRead } from "./provision-card.logic";

/** Keep the cited passage visible while the full read is pending or unavailable. */
const FullProvisionWording = ({
  extent,
  outcome,
  passage,
  placement,
  statuteAnchors,
  wordings,
}: {
  extent: ProvisionWordingExtent;
  outcome: FullProvisionOutcome;
  passage: ProvisionCardPassage;
  placement: ProvisionCardPlacement;
  statuteAnchors: StatuteAnchorScheme;
  wordings: readonly CitedWording[];
}) => {
  switch (outcome.type) {
    case "pending":
      return (
        <>
          <PassageBody
            extent={extent}
            passage={passage}
            placement={placement}
            statuteAnchors={statuteAnchors}
          />
          <ProvisionWordingSkeleton />
        </>
      );
    case "unavailable":
      return (
        <>
          <PassageBody
            extent={extent}
            passage={passage}
            placement={placement}
            statuteAnchors={statuteAnchors}
          />
          <ProvisionTextUnavailable scope="full" />
        </>
      );
    case "text":
      return (
        <PassageBody
          extent={extent}
          passage={provisionCardPassage(wordings, {
            scheme: statuteAnchors,
            wording: outcome.wording,
          })}
          placement={placement}
          statuteAnchors={statuteAnchors}
        />
      );
    default:
      outcome satisfies never;
      return panic("Unhandled full provision outcome");
  }
};

type CitedProvisionExpansionProps = {
  citations: readonly CitedProvisionTarget[];
  full: FullProvisionRead;
  onToggleFull: MouseEventHandler<HTMLButtonElement>;
  /** Whether the reader requested the whole provision rather than the cited parts. */
  showsFull: boolean;
  wordings: readonly CitedWording[];
  placement?: ProvisionCardPlacement;
};

/**
 * Lines of wording a folded margin card shows: enough to recognise the
 * provision, few enough that a paragraph citing many provisions keeps its
 * cards beside it.
 */
const GUTTER_GLIMPSE_LINES = "max-h-[2lh]";

/**
 * How much wording a card shows. Under a paragraph the card grows with the
 * reader's single scroll. The margin is shared by every note on the page and
 * each is pushed down by the ones above it, so a margin card never grows
 * past a fixed height: folded it shows a glimpse, open it scrolls inside.
 */
const WordingFrame = ({
  children,
  expanded,
  placement,
}: {
  children: ReactNode;
  expanded: boolean;
  placement: ProvisionCardPlacement;
}): ReactNode => {
  if (placement === "inline") {
    return children;
  }
  return expanded ? (
    <ScrollArea
      axis="vertical"
      className="max-h-64"
      data-slot="provision-card-scroll"
      scrollFade
    >
      {children}
    </ScrollArea>
  ) : (
    <div
      className={cn(
        "block overflow-hidden",
        GUTTER_NOTE_TYPE,
        GUTTER_GLIMPSE_LINES,
      )}
      data-slot="provision-card-glimpse"
    >
      {children}
    </div>
  );
};

/**
 * One cited provision beside the paragraph that cites it: one header row,
 * where the provision sits when that fits on a line, then each cited part
 * in full and, on request, the rest of the provision around them. Every
 * citation of the provision in the paragraph shares the card. Rendered by
 * the paragraph owner, never by its inline citation link.
 */
export const CitedProvisionExpansion = ({
  citations,
  full,
  onToggleFull,
  showsFull,
  wordings,
  placement = "inline",
}: CitedProvisionExpansionProps) => {
  const [expanded, setExpanded] = useState(false);
  const contentId = useId();
  const messages = useReaderMessages();
  const first = citations.at(0) ?? panic("A provision card without citations");
  const statuteAnchors = statuteAnchorSchemeFor(first.document.country);
  const passage = provisionCardPassage(wordings);
  const outcome = fullProvisionOutcome(full);
  const displaysFullText = showsFull && outcome.type === "text";
  const label = messages.formatLabelList(provisionCardLabels(citations));
  const firstWording = wordings.at(0)?.wording;
  const foldable =
    provisionCardScope(citations) === PROVISION_CARD_SCOPE.parts &&
    passage.type === "passage" &&
    passage.blocks.length > 0;
  const extent = placement === "gutter" && !expanded ? "glimpse" : "all";
  const toggleExpanded = () => setExpanded((current) => !current);

  return (
    <ReaderInsetBox
      className={cn(
        PROVISION_CARD_GROUP,
        "flex flex-col gap-1.5",
        placement === "inline" ? "my-2" : "w-full",
      )}
      data-reader-chrome=""
      data-placement={placement}
      data-slot="provision-card"
      density="compact"
    >
      <div className="flex min-w-0 items-center gap-1.5">
        <Button
          aria-controls={contentId}
          aria-expanded={expanded}
          aria-label={label}
          data-slot="provision-card-trigger"
          onClick={toggleExpanded}
          size="icon-xs"
          variant="ghost"
        >
          <DirectionalIcon
            className={cn(expanded && "rotate-90")}
            flip={!expanded}
            icon={ChevronRightIcon}
          />
        </Button>
        <div className="min-w-0 flex-1">
          <ProvisionCardHeader
            actionPresence={PEEK_ACTION_PRESENCE.revealOnCard}
            label={label}
            provision={first}
          />
        </div>
      </div>
      <div
        className={cn(
          "contents",
          !expanded && placement === "inline" && "hidden",
        )}
        id={contentId}
      >
        <span className={cn("contents", !expanded && "hidden")}>
          <ProvisionTrailLine
            language={firstWording?.language}
            trail={provisionTrail({ label, passage, wording: firstWording })}
          />
        </span>
        <WordingFrame expanded={expanded} placement={placement}>
          {foldable && showsFull ? (
            <FullProvisionWording
              extent={extent}
              outcome={outcome}
              passage={passage}
              placement={placement}
              statuteAnchors={statuteAnchors}
              wordings={wordings}
            />
          ) : (
            <PassageBody
              extent={extent}
              passage={passage}
              placement={placement}
              statuteAnchors={statuteAnchors}
            />
          )}
        </WordingFrame>
        {foldable && (
          <span
            className={cn("reader-chrome self-start", !expanded && "hidden")}
          >
            <Button
              aria-expanded={displaysFullText}
              disabled={showsFull && outcome.type === "pending"}
              disabledReason={messages["common.loading"]}
              onClick={(event) => {
                event.stopPropagation();
                onToggleFull(event);
              }}
              size="xs"
              variant="link"
            >
              {displaysFullText
                ? messages["statutes.showCitedPartOnly"]
                : messages["statutes.showFullProvision"]}
            </Button>
          </span>
        )}
      </div>
    </ReaderInsetBox>
  );
};

/**
 * The peek's body, read only while the peek is open: where the provision
 * sits and its wording. The shell bounds its height and scrolls it, so a
 * long provision never runs past the screen edge.
 */
export const CitedProvisionPeek = ({
  provision,
  wordings,
}: {
  provision: CitedProvisionTarget;
  wordings: readonly CitedWording[];
}) => {
  const passage = provisionCardPassage(wordings);
  const wording = wordings.at(0)?.wording;
  const label = provision.payload.provisionLabel;
  return (
    <>
      <ProvisionTrailLine
        language={wording?.language}
        trail={provisionTrail({ label, passage, wording })}
      />
      <PassageBody
        passage={passage}
        statuteAnchors={statuteAnchorSchemeFor(provision.document.country)}
      />
    </>
  );
};

type CitedProvisionLinkProps = {
  children: ReactNode;
  className?: string | undefined;
  provision: CitedProvisionTarget;
  /** The peek's body, which reads the wording once it is mounted. */
  body: ReactNode;
};

/** Hover or a plain click peeks at wording without interrupting the sentence. */
export const CitedProvisionLink = ({
  children,
  className,
  provision,
  body,
}: CitedProvisionLinkProps) => {
  const { provisionPageLink } = useReaderAdapters();
  return (
    <ReferencePeek
      body={body}
      header={{
        primary: provision.payload.provisionLabel,
        meta: useProvisionHeaderMeta(provision),
      }}
      target={useProvisionPeekTarget(provision)}
      className={cn(LEGAL_CITATION_LINK_CLASS_NAME, className)}
      trigger={{ type: "link", element: provisionPageLink(provision) }}
    >
      {children}
    </ReferencePeek>
  );
};
