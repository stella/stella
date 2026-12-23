import { useRef, useState } from "react";
import type { ComponentProps, RefObject } from "react";

import { RELEASED_CITATION_STYLE_IDS } from "@stll/api-contract/citation-styles";
import type { ReleasedCitationStyleId } from "@stll/api-contract/citation-styles";
import type { ReaderCopyMode } from "@stll/api-contract/legal-reader-annotations";
import { quotationMarksFor } from "@stll/citations/quotation";
import {
  punctuateCitation,
  selectionCopyText,
} from "@stll/citations/quoted-copy";
import type { SelectionCopyText } from "@stll/citations/quoted-copy";
import { useExternalSyncEffect } from "@stll/ui/effects";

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

export const bookCopyText = (
  { book, pages, quote, style }: CopiedPassage,
  mode: ReaderCopyMode,
): SelectionCopyText => {
  const cited = style === null ? null : citeBook({ book, pages, style });
  return selectionCopyText({
    citation: cited === null ? null : punctuateCitation(cited.text.runs),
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
  const menuRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  useExternalSyncEffect(() => {
    if (!open) {
      return undefined;
    }
    // The menu is portaled out of its bar and never takes the focus, which
    // would drop the selected words, so its owner closes it.
    const onPress = ({ target }: PointerEvent) => {
      const isInside =
        target instanceof Node &&
        (barRef.current?.contains(target) === true ||
          menuRef.current?.contains(target) === true);
      if (!isInside) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setOpen(false);
      }
    };
    // Pressing a choice must not collapse the selected words either.
    const keepSelection = (event: MouseEvent) => {
      const { target } = event;
      if (target instanceof Node && menuRef.current?.contains(target)) {
        event.preventDefault();
      }
    };
    document.addEventListener("mousedown", keepSelection, true);
    document.addEventListener("pointerdown", onPress, true);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", keepSelection, true);
      document.removeEventListener("pointerdown", onPress, true);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [barRef, open]);
  return (
    <SelectionCopyMenu
      {...modesOf(passage)}
      barRef={barRef}
      copy={copy}
      doc={document}
      menuRef={menuRef}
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
