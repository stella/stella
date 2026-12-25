import { useState } from "react";
import type { ReactNode } from "react";

import { panic } from "better-result";

import type { CourtTierLabel as CourtTier } from "@stll/api-contract/case-law-court-tiers";
import { Button } from "@stll/ui/button";
import {
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
} from "@stll/ui/collapsible";
import { DottedDetail } from "@stll/ui/dotted-detail";

import { CourtTierBadge } from "./court-tier-badge";
import { useReaderMessages } from "./reader-adapters";
import { ReaderAiLabel } from "./reader-ai-label";

/** The court's own chip, where the registry abbreviates it. */
type CourtChip = { abbreviation: string; tier: CourtTier };

/**
 * Who wrote a block of top matter.
 *
 * The court's headnote and the model's are drawn the same way — same
 * typography, same label, same fold — so the mark is the only thing that
 * separates them, and every block carries one. A discriminator rather than an
 * `isAi` flag: the next origin a decision gains is a branch here, not a second
 * boolean that can be set with the first.
 */
export type HeadnoteOrigin =
  | { type: "ai" }
  | { type: "court"; chip: CourtChip | null; court: string }
  /** The court's words about the decision, published apart from its text. */
  | { type: "court-publication"; chip: CourtChip | null; court: string };

/**
 * The section's name and who wrote it, in words: "Legal sentence, written by
 * AI". The author is a fact the reader decides by, so it always stands on the
 * page; only what it means waits in the card. A court keeps its chip where
 * the registry abbreviates it.
 */
const HeadnoteByline = ({
  label,
  origin,
  section,
}: {
  label: string;
  origin: HeadnoteOrigin;
  section: (words: ReactNode) => ReactNode;
}): ReactNode => {
  const messages = useReaderMessages();

  switch (origin.type) {
    case "ai":
      return messages.headnoteByAi({
        label,
        section,
        author: (words) => <ReaderAiLabel context="caseLaw" label={words} />,
      });
    case "court":
    case "court-publication":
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
              <DottedDetail
                data-slot="court-label"
                detail={
                  origin.type === "court"
                    ? messages["caseLaw.viewer.courtWordsInText"]
                    : messages.courtWordsPublished(origin.court)
                }
                title={messages["caseLaw.viewer.courtWordsTitle"]}
              >
                {words}
              </DottedDetail>
            ),
          })}
        </>
      );
    default:
      origin satisfies never;
      return panic(`Unhandled headnote origin: ${String(origin)}`);
  }
};

type HeadnoteBlockProps = {
  children: ReactNode;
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
 * Text that is not the decision's own is marked `data-reader-chrome` and carries no
 * `data-anchor`, so it can be neither highlighted, cited, nor pulled into a
 * quotation of the passage beside it.
 */
export const HeadnoteBlock = ({
  children,
  defaultOpen,
  forceOpen = false,
  label,
  origin,
}: HeadnoteBlockProps) => {
  // The default is the same on the server and on the client, so the first
  // paint is the final one.
  const [openedByReader, setOpenedByReader] = useState(defaultOpen);

  return (
    <div className="mt-4 first:mt-0" data-slot="headnote-block">
      <Collapsible
        data-reader-chrome={origin.type === "court" ? undefined : ""}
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
            label={label}
            origin={origin}
            section={(words) => (
              <CollapsibleTrigger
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
