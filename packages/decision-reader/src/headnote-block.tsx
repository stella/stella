import { useId, useState } from "react";
import type { ReactNode } from "react";

import { panic } from "better-result";

import { BidiText } from "@stll/ui/bidi-text";
import {
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
} from "@stll/ui/collapsible";
import { DottedDetail } from "@stll/ui/dotted-detail";
import { ChevronDownIcon } from "@stll/ui/icons";
import { cn } from "@stll/ui/utils";

import { CourtTierBadge } from "./court-tier-badge";
import type { HeadnoteOrigin } from "./headnote-origin.logic";
import { leadSentenceSize } from "./lead-sentence.logic";
import type { LeadSentenceSize } from "./lead-sentence.logic";
import { TextPlaceProvider } from "./lead-text";
import { useReaderMessages } from "./reader-adapters";
import { DecisionAiLabel } from "./reader-ai-label";

/**
 * The section's name and who wrote it, in words: "Legal sentence, written by
 * AI". The author is a fact the reader decides by, so it always stands on the
 * page; only what it means waits in the card. A court keeps its chip where
 * the registry abbreviates it. Where nobody says who wrote the text, the line
 * names where it was published and claims no author.
 *
 * The words are the interface's and run the way its language does, on the
 * line the decision's own text starts on.
 */
const HeadnoteByline = ({
  authorId,
  label,
  origin,
  section,
}: {
  /** The words after the section's name, which its toggle is also named by. */
  authorId: string;
  label: string;
  origin: HeadnoteOrigin;
  section: (words: ReactNode) => ReactNode;
}): ReactNode => {
  const messages = useReaderMessages();

  switch (origin.type) {
    case "ai":
      return (
        <BidiText as="span">
          {messages.headnoteByAi({
            label,
            section,
            author: (words) => (
              <span id={authorId}>
                <DecisionAiLabel label={words} />
              </span>
            ),
          })}
        </BidiText>
      );
    case "court":
      return (
        <>
          {origin.chip !== null && (
            <CourtTierBadge
              abbreviation={origin.chip.abbreviation}
              className="me-1.5 align-middle"
              tier={origin.chip.tier}
            />
          )}
          <BidiText as="span">
            {messages.headnoteByCourt({
              court: origin.court,
              label,
              section,
              author: (words) => (
                <span id={authorId}>
                  <DottedDetail
                    data-slot="court-label"
                    detail={
                      <>
                        {messages.courtWordsPublished(origin.court)}
                        {origin.standing === "not-part-of-decision" && (
                          <> {messages["caseLaw.viewer.courtWordsNotPart"]}</>
                        )}
                      </>
                    }
                    title={messages["caseLaw.viewer.courtWordsTitle"]}
                  >
                    {words}
                  </DottedDetail>
                </span>
              ),
            })}
          </BidiText>
        </>
      );
    case "not-stated":
      return (
        <BidiText as="span">
          {origin.source === null
            ? section(label)
            : messages.headnoteFromSource({
                label,
                section,
                source: origin.source,
                author: (words) => <span id={authorId}>{words}</span>,
              })}
        </BidiText>
      );
    default:
      origin satisfies never;
      return panic(`Unhandled headnote origin: ${String(origin)}`);
  }
};

/** Whether the line says anything after the section's name. */
const namesOrigin = (origin: HeadnoteOrigin): boolean =>
  origin.type !== "not-stated" || origin.source !== null;

/**
 * Where a text stands. `decision-document` carries the document's own anchors
 * and can be marked and quoted; `beside-decision` is text about the decision
 * that must never be quoted as its passage. Not who wrote it.
 */
type HeadnoteContent = "decision-document" | "beside-decision";

const BYLINE_CLASS_NAME =
  "reader-chrome text-muted-foreground text-[calc(0.8125rem*var(--reader-text-scale))]";

/**
 * How each size is set. The larger one steps down in a narrow reader (a
 * phone, the side panel); the other inherits the decision's own type.
 */
const LEAD_SENTENCE_CLASS = {
  large:
    "text-[calc(1.25rem*var(--reader-text-scale))] leading-normal text-pretty @lg:text-[calc(1.4375rem*var(--reader-text-scale))]",
  reading: "",
} as const satisfies Record<LeadSentenceSize, string>;

/**
 * The sentence a decision opens with: the reason most readers came, so a
 * short one is set larger than the text under it, in the same serif, with no
 * box and no fold. A long one is read like the decision itself. Its byline
 * comes first, so whose words these are is read before them.
 */
export const HeadnoteLead = ({
  characters,
  children,
  content,
  label,
  origin,
}: {
  /** The length of the sentence's own text, which decides its size. */
  characters: number;
  children: ReactNode;
  content: HeadnoteContent;
  label: string;
  origin: HeadnoteOrigin;
}) => (
  <div
    className="@container mb-6"
    data-reader-chrome={content === "decision-document" ? undefined : ""}
    data-slot="headnote-lead"
  >
    <div
      className={BYLINE_CLASS_NAME}
      data-reader-chrome=""
      data-slot="headnote-byline"
    >
      <HeadnoteByline
        authorId={useId()}
        label={label}
        origin={origin}
        section={(words): ReactNode => words}
      />
    </div>
    <div
      className={cn("mt-2", LEAD_SENTENCE_CLASS[leadSentenceSize(characters)])}
      data-size={leadSentenceSize(characters)}
      data-slot="headnote-lead-text"
    >
      <TextPlaceProvider value="lead">{children}</TextPlaceProvider>
    </div>
  </div>
);

type HeadnoteBlockProps = {
  children: ReactNode;
  content: HeadnoteContent;
  /** Whether the section opens with the page, before the reader touches it. */
  defaultOpen: boolean;
  /** Held open while what the reader is looking for sits inside it. */
  forceOpen?: boolean | undefined;
  /** The section's name — the same words whoever wrote the text under it. */
  label: string;
  origin: HeadnoteOrigin;
};

/**
 * One named section of a decision's top matter: a headnote or an abstract,
 * under its own label and the name of who wrote it.
 *
 * The body inherits the article's serif, size and line-height, so the text
 * reads as part of the decision whoever wrote it; only the label is chrome.
 * Text that stands beside the decision is marked `data-reader-chrome` and carries no
 * `data-anchor`, so it can be neither highlighted, cited, nor pulled into a
 * quotation of the passage beside it.
 */
export const HeadnoteBlock = ({
  children,
  content,
  defaultOpen,
  forceOpen = false,
  label,
  origin,
}: HeadnoteBlockProps) => {
  // The default is the same on the server and on the client, so the first
  // paint is the final one.
  const id = useId();
  const toggleId = `${id}toggle`;
  const authorId = `${id}author`;
  const [openedByReader, setOpenedByReader] = useState(defaultOpen);

  return (
    // A ruled row, so a closed section reads as something to open rather
    // than as a caption with nothing under it.
    <div className="border-border -mt-px border-y" data-slot="headnote-block">
      <Collapsible
        className="group/headnote"
        data-reader-chrome={content === "decision-document" ? undefined : ""}
        onOpenChange={(nextOpen) => {
          // Held open by a find match, not by the reader: recording it as
          // their choice would leave the section open once the match moves on.
          if (forceOpen) {
            return;
          }
          setOpenedByReader(nextOpen);
        }}
        open={openedByReader || forceOpen}
      >
        {/* Only the name folds the section. The author stands beside it: a
          control nested in the trigger would be interactive content inside
          interactive content. Both come before the text they describe, so
          assistive technology announces who wrote it first. */}
        <div
          className={cn(BYLINE_CLASS_NAME, "relative py-2.5 pe-6")}
          data-reader-chrome=""
          data-slot="headnote-byline"
        >
          <HeadnoteByline
            authorId={authorId}
            label={label}
            origin={origin}
            section={(words) => (
              // The name toggles, and its reach covers the row up to the
              // author's words, which stand above it as their own control.
              // Two sections of one name can stand here, one per author.
              <CollapsibleTrigger
                aria-labelledby={
                  namesOrigin(origin) ? `${toggleId} ${authorId}` : undefined
                }
                id={toggleId}
                className="hover:text-foreground focus-visible:ring-ring static cursor-pointer rounded-xs text-start transition-colors outline-none after:absolute after:inset-0 focus-visible:ring-2"
              >
                {words}
              </CollapsibleTrigger>
            )}
          />
          <ChevronDownIcon
            aria-hidden="true"
            className="pointer-events-none absolute end-0 top-1/2 size-4 -translate-y-1/2 transition-transform group-data-open/headnote:rotate-180 motion-reduce:transition-none"
          />
        </div>
        <CollapsiblePanel>
          <div className="pt-1 pb-4">{children}</div>
        </CollapsiblePanel>
      </Collapsible>
    </div>
  );
};
