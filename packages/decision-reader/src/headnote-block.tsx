import { useId, useState } from "react";
import type { ReactNode } from "react";

import { panic } from "better-result";

import { Button } from "@stll/ui/button";
import {
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
} from "@stll/ui/collapsible";
import { DottedDetail } from "@stll/ui/dotted-detail";

import { CourtTierBadge } from "./court-tier-badge";
import type { HeadnoteOrigin } from "./headnote-origin.logic";
import { useReaderMessages } from "./reader-adapters";
import { ReaderAiLabel } from "./reader-ai-label";

/**
 * The section's name and who wrote it, in words: "Legal sentence, written by
 * AI". The author is a fact the reader decides by, so it always stands on the
 * page; only what it means waits in the card. A court keeps its chip where
 * the registry abbreviates it. Where nobody says who wrote the text, the line
 * names where it was published and claims no author.
 */
const HeadnoteByline = ({
  label,
  origin,
  section,
  authorId,
}: {
  label: string;
  origin: HeadnoteOrigin;
  section: (words: ReactNode) => ReactNode;
  /** The words after the section's name, which its toggle is also named by. */
  authorId: string;
}): ReactNode => {
  const messages = useReaderMessages();

  switch (origin.type) {
    case "ai":
      return messages.headnoteByAi({
        label,
        section,
        author: (words) => (
          <span id={authorId}>
            <ReaderAiLabel context="caseLaw" label={words} />
          </span>
        ),
      });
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
        </>
      );
    case "not-stated":
      return origin.source === null
        ? section(label)
        : messages.headnoteFromSource({
            label,
            section,
            source: origin.source,
            author: (words) => <span id={authorId}>{words}</span>,
          });
    default:
      origin satisfies never;
      return panic(`Unhandled headnote origin: ${String(origin)}`);
  }
};

/** Whether the line says anything after the section's name. */
const namesOrigin = (origin: HeadnoteOrigin): boolean =>
  origin.type !== "not-stated" || origin.source !== null;

type HeadnoteBlockProps = {
  children: ReactNode;
  /**
   * Where the text stands. `decision-document` carries the document's own
   * anchors and can be marked and quoted; `beside-decision` is text about the
   * decision that must never be quoted as its passage. Not who wrote it.
   */
  content: "decision-document" | "beside-decision";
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
    <div className="mt-4 first:mt-0" data-slot="headnote-block">
      <Collapsible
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
          className="reader-chrome text-muted-foreground text-[calc(0.75rem*var(--reader-text-scale))]"
          data-reader-chrome=""
          data-slot="headnote-byline"
        >
          <HeadnoteByline
            authorId={authorId}
            label={label}
            origin={origin}
            section={(words) => (
              <CollapsibleTrigger
                // Two sections of one name can stand here, one per author.
                aria-labelledby={
                  namesOrigin(origin) ? `${toggleId} ${authorId}` : undefined
                }
                id={toggleId}
                render={<Button size="inline" variant="muted" />}
              >
                {words}
              </CollapsibleTrigger>
            )}
          />
        </div>
        <CollapsiblePanel>
          <div className="mt-2">{children}</div>
        </CollapsiblePanel>
      </Collapsible>
    </div>
  );
};
