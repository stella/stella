import type { ComponentProps } from "react";

import { NATIONAL_CITATION_STYLE } from "@stll/citations/citation-style";
import { isCitableDecisionIdentifier } from "@stll/legal-ast/decision-identifier";

import type { ReaderAnnotationTarget } from "@/components/legal-reader/annotations/reader-annotation-target";
import {
  copyTextFor,
  readerStyleChoice,
} from "@/components/legal-reader/annotations/reader-copy-text.logic";
import { CitationStyleLine } from "@/components/legal-reader/citation-style-line";
import { SelectionCopyMenu } from "@/components/selection-toolbar-actions";
import { useCitationStyles } from "@/lib/organization/use-citation-style";

type ReaderCopyMenuProps = Pick<
  ComponentProps<typeof SelectionCopyMenu>,
  "barRef" | "copy" | "doc" | "onOpenChange" | "open" | "surfaceRef"
> & {
  selected: Parameters<typeof copyTextFor>[0]["selected"];
  target: ReaderAnnotationTarget;
};

/** The copy menu over a decision or an act, cited in the person's style. */
export const ReaderCopyMenu = ({
  barRef,
  copy,
  doc,
  onOpenChange,
  open,
  selected,
  surfaceRef,
  target,
}: ReaderCopyMenuProps) => {
  const styles = useCitationStyles();
  const style = styles?.primary.style ?? NATIONAL_CITATION_STYLE;
  const { locator, spans } = selected;
  const choice =
    styles === null
      ? null
      : readerStyleChoice({ locator, spans, target }, styles.primary);
  return (
    <SelectionCopyMenu
      {...(target.type === "decision" &&
      !isCitableDecisionIdentifier(target.caseNumberType)
        ? { modes: ["textOnly"] as const }
        : {})}
      barRef={barRef}
      copy={copy}
      doc={doc}
      onOpenChange={onOpenChange}
      open={open}
      quote={selected.cleanText}
      {...(surfaceRef === undefined ? {} : { surfaceRef })}
      {...(styles === null || choice === null
        ? {}
        : {
            styleLine: (
              <CitationStyleLine {...choice} onChoose={styles.choose} />
            ),
          })}
      textFor={(mode, quote) =>
        copyTextFor({
          mode,
          selected: { cleanText: quote, locator, spans },
          style,
          target,
        })
      }
    />
  );
};
