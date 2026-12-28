import { useState } from "react";
import type { ReactNode } from "react";

import { useTranslations } from "use-intl";

import { READER_COPY_MODES } from "@stll/api-contract/legal-reader-annotations";
import type { ReaderCopyMode } from "@stll/api-contract/legal-reader-annotations";
import type { CitationRun } from "@stll/citations/citation-text";
import type { QuotationMarks } from "@stll/citations/quotation";
import {
  punctuateCitation,
  selectionCopyText,
} from "@stll/citations/quoted-copy";
import type { SelectionCopyText } from "@stll/citations/quoted-copy";
import { Button } from "@stll/ui/button";
import { MenuPreviewLayout } from "@stll/ui/preview-pane";

import type { CopyControlState } from "@/components/copy-control";
import { CopiedTextPreview } from "@/components/legal-reader/copied-text-preview";
import { previewQuotation } from "@/components/legal-reader/quotation-preview.logic";
import { detached } from "@/lib/detached";

type CitedQuote = {
  citation: string | readonly CitationRun[];
  /** The source language's quotation marks (`quotationMarksFor`). */
  marks: QuotationMarks;
  quote: string;
};

/** A quotation and its citation as one copy choice writes them. */
export const citedQuoteText = (
  { citation, marks, quote }: CitedQuote,
  mode: ReaderCopyMode,
): SelectionCopyText =>
  selectionCopyText({
    citation: punctuateCitation(citation),
    marks,
    mode,
    quote,
  });

/**
 * The copy choices for a cited passage, each previewed as the reader hovers
 * or focuses it. The surface owns the container (the readers' selection bar,
 * a quotation's popover) and its Copy; this owns the choices it writes
 * through that Copy.
 */
export const CitationCopyOptions = ({
  citation,
  control,
  marks,
  onCopied,
  quote,
  styleLine,
}: CitedQuote & {
  /** The surface's Copy, which shows the confirmation on its trigger. */
  control: CopyControlState;
  /** After a successful copy, so the surface can close and clean up. */
  onCopied: () => void;
  /** The style the citation is written in, at the foot of the preview. */
  styleLine?: ReactNode;
}) => {
  const t = useTranslations();
  const [previewMode, setPreviewMode] = useState<ReaderCopyMode>(
    READER_COPY_MODES[0],
  );
  const previewQuote = previewQuotation(quote);
  const textFor = (mode: ReaderCopyMode, words: string) =>
    citedQuoteText({ citation, marks, quote: words }, mode);

  return (
    <MenuPreviewLayout
      preview={
        <>
          <CopiedTextPreview
            segments={textFor(previewMode, previewQuote).segments}
          />
          {styleLine}
        </>
      }
      previewWidth="remaining"
    >
      {READER_COPY_MODES.map((mode) => (
        <Button
          className="block w-full"
          focusRing="inside"
          variant="plain"
          key={mode}
          onClick={() => {
            const text = textFor(mode, quote);
            detached(
              (async () => {
                // A failed copy keeps the menu open, so the reader can retry.
                if (await control.copy(text)) {
                  onCopied();
                }
              })(),
              "citation-copy.copy",
            );
          }}
          onFocus={() => setPreviewMode(mode)}
          // A press must not move focus: the readers' selection would clear.
          onMouseDown={(event) => event.preventDefault()}
          onMouseEnter={() => setPreviewMode(mode)}
        >
          <span className="hover:bg-accent block rounded-sm px-2 py-1.5 text-xs whitespace-nowrap">
            {t(`legalReader.copyMenu.${mode}`)}
          </span>
        </Button>
      ))}
    </MenuPreviewLayout>
  );
};
