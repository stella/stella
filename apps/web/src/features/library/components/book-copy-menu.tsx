import { useState } from "react";
import type { ComponentProps, RefObject } from "react";

import { RELEASED_CITATION_STYLE_IDS } from "@stll/api-contract/citation-styles";
import type { ReleasedCitationStyleId } from "@stll/api-contract/citation-styles";
import type { ReaderCopyMode } from "@stll/api-contract/legal-reader-annotations";
import { quotationMarksFor } from "@stll/citations/quotation";
import {
  inlineCitationText,
  punctuateCitation,
  selectionCopyText,
} from "@stll/citations/quoted-copy";
import type {
  SelectionCitation,
  SelectionCopyText,
} from "@stll/citations/quoted-copy";

import type { CopyControlState } from "@/components/copy-control";
import { CitationStyleLine } from "@/components/legal-reader/citation-style-line";
import { SelectionCopyMenu } from "@/components/selection-toolbar-actions";
import { citeBook } from "@/features/library/cited-book";
import type { LibraryBook } from "@/features/library/cited-book";
import type { LibraryPages } from "@/features/library/library-passage";

/** What is copied from a book: the words chosen, or the book alone. */
export type CopiedPassage = {
  book: LibraryBook & { work: { jurisdiction: string | null } };
  pages: LibraryPages | null;
  quote: string;
  /** Null until the reader's style is known. */
  style: ReleasedCitationStyleId | null;
};

type CopyModes = NonNullable<ComponentProps<typeof SelectionCopyMenu>["modes"]>;

const CITATION_ALONE = ["citationOnly"] as const satisfies CopyModes;
const WORDS_ALONE = ["textOnly"] as const satisfies CopyModes;

const bookCitation = ({
  book,
  pages,
  style,
}: Omit<CopiedPassage, "quote">): SelectionCitation | null => {
  const cited = style === null ? null : citeBook({ book, pages, style });
  return cited === null ? null : punctuateCitation(cited.text.runs);
};

/** The book as a sentence names it: cited, or by its title alone. */
export const bookInSentence = (passage: CopiedPassage): string => {
  const citation = bookCitation(passage);
  return citation === null
    ? passage.book.work.title
    : inlineCitationText(citation);
};

export const bookCopyText = (
  { book, pages, quote, style }: CopiedPassage,
  mode: ReaderCopyMode,
): SelectionCopyText => {
  const citation = bookCitation({ book, pages, style });
  return selectionCopyText({
    citation,
    marks: quotationMarksFor({
      country: book.work.jurisdiction,
      language: book.work.language,
    }),
    mode,
    quote,
  });
};

const modesOf = ({ quote, style }: CopiedPassage): { modes?: CopyModes } => {
  if (style === null) {
    return { modes: WORDS_ALONE };
  }
  return quote === "" ? { modes: CITATION_ALONE } : {};
};

/** The readers' copy menu over a book, cited in the reader's style. */
export const BookCopyMenu = ({
  barRef,
  copy,
  onChooseStyle,
  passage,
}: {
  /** The bar the menu opens from. */
  barRef: RefObject<HTMLDivElement | null>;
  copy: CopyControlState<"selection">;
  /** Absent where the style is not chosen beside the copy. */
  onChooseStyle?: ((style: ReleasedCitationStyleId) => void) | undefined;
  passage: CopiedPassage;
}) => {
  const [open, setOpen] = useState(false);
  return (
    <SelectionCopyMenu
      {...modesOf(passage)}
      barRef={barRef}
      copy={copy}
      doc={document}
      onOpenChange={setOpen}
      open={open}
      quote={passage.quote}
      {...(passage.style === null || onChooseStyle === undefined
        ? {}
        : {
            styleLine: (
              <CitationStyleLine
                choices={RELEASED_CITATION_STYLE_IDS}
                onChoose={onChooseStyle}
                style={passage.style}
              />
            ),
          })}
      textFor={(mode, quote) => bookCopyText({ ...passage, quote }, mode)}
    />
  );
};
