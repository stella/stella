import { useState } from "react";

import { useTranslations } from "use-intl";

import { READER_COPY_MODES } from "@stll/api-contract/legal-reader-annotations";
import type { ReaderCopyMode } from "@stll/api-contract/legal-reader-annotations";
import { Button } from "@stll/ui/button";
import { MenuPreviewLayout, PreviewPane } from "@stll/ui/preview-pane";

import type { CopyControlState } from "@/components/copy-control";
import { previewQuotation } from "@/components/legal-reader/citation-copy.logic";
import type { QuotationMarks } from "@/components/legal-reader/citation-copy.logic";
import {
  punctuateCitation,
  selectionCopyText,
} from "@/components/selection-toolbar-copy.logic";
import { detached } from "@/lib/detached";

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
}: {
  citation: string;
  /** The surface's Copy, which shows the confirmation on its trigger. */
  control: CopyControlState;
  /** The source language's quotation marks (`quotationMarksFor`). */
  marks: QuotationMarks;
  /** After a successful copy, so the surface can close and clean up. */
  onCopied: () => void;
  quote: string;
}) => {
  const t = useTranslations();
  const [previewMode, setPreviewMode] = useState<ReaderCopyMode | null>(null);
  const previewQuote = previewQuotation(quote);
  const textFor = (mode: ReaderCopyMode, words: string) =>
    selectionCopyText({
      citation: punctuateCitation(citation),
      marks,
      mode,
      quote: words,
    }).plain;

  return (
    <MenuPreviewLayout
      preview={
        // The submenu paints over the pane rather than in it, so its floor
        // is the viewport's, not the pane's.
        <PreviewPane
          className="w-[min(18rem,calc(100vw-9rem))]"
          overflow="scroll"
        >
          {previewMode !== null && (
            <p className="text-foreground text-2xs leading-snug whitespace-pre-wrap">
              {textFor(previewMode, previewQuote)}
            </p>
          )}
        </PreviewPane>
      }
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
