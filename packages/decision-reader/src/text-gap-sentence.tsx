import { readableTextGapKind } from "@stll/legal-ast/inline";
import type { TextGap, TextGapKind } from "@stll/legal-ast/inline";
import { gapFields, officialTextLacks } from "@stll/legal-ast/text-gap";
import type { GapElsewhere } from "@stll/legal-ast/text-gap";

import { useReaderMessages } from "./reader-adapters";
import type { ReaderMessageKey } from "./reader-adapters";
import { readerHref, useSourceLinkPolicy } from "./source-link-policy";
import "./reader.css";

const TEXT_GAP_MESSAGE_KEYS = {
  picture: "statutes.textGap.picture",
  table: "statutes.textGap.table",
  formula: "statutes.textGap.formula",
  characters: "statutes.textGap.characters",
  "unclear-boundary": "statutes.textGap.unclearBoundary",
  "separate-file": "statutes.textGap.separateFile",
  "left-out": "statutes.textGap.leftOut",
  "amends-other-act": "statutes.textGap.amendsOtherAct",
  "printed-elsewhere": "statutes.textGap.printedElsewhere",
  "note-only": "statutes.textGap.noteOnly",
  "nothing-printed": "statutes.textGap.nothingPrinted",
  "title-page-only": "statutes.textGap.titlePageOnly",
  "missing-in-source": "statutes.textGap.missingInSource",
  "missing-in-source-part": "statutes.textGap.missingInSourcePart",
  "most-of-act": "statutes.textGap.mostOfAct",
  other: "statutes.textGap.other",
} as const satisfies Record<TextGapKind, ReaderMessageKey>;

/** What is known about missing words, and the way to the official wording. */
export const TextGapSentence = ({
  gap,
  insideLink = false,
}: {
  gap: TextGap;
  insideLink?: boolean;
}) => {
  const messages = useReaderMessages();
  const sourceLinks = useSourceLinkPolicy();
  const file = readerHref(gap.file, sourceLinks);
  // Where the official text lacks the words too, it has nothing more to read.
  const official = officialTextLacks(gap) ? null : sourceLinks.officialUrl;
  const href = file ?? official;
  return (
    <>
      {messages[TEXT_GAP_MESSAGE_KEYS[readableTextGapKind(gap.kind)]]}
      {gap.page !== undefined && ` ${messages.textGapPage(gap.page)}`}
      {href !== null && !insideLink && (
        <>
          {" "}
          <a
            className="decoration-border underline underline-offset-2 hover:decoration-current"
            href={href}
            rel="noopener noreferrer"
            target="_blank"
          >
            {
              messages[
                file === undefined
                  ? "statutes.textGap.openOfficialText"
                  : "statutes.textGap.openFile"
              ]
            }
          </a>
        </>
      )}
    </>
  );
};

/**
 * What is missing in the act or the part around a text shown alone. It stands
 * before that text, so nobody reads the text as whole first. Marks that say
 * the same are one line. The contract leaves the marks out where there are none.
 */
export const GapsAroundLines = ({
  gaps,
}: {
  gaps: readonly GapElsewhere[] | undefined;
}) =>
  gaps !== undefined &&
  [...new Map(gaps.map((gap) => [JSON.stringify(gapFields(gap)), gap]))].map(
    ([said, gap]) => (
      <p
        className="reader-chrome text-muted-foreground text-xs text-pretty"
        data-reader-chrome=""
        data-slot="gap-around"
        key={said}
      >
        <TextGapSentence gap={gap} />
      </p>
    ),
  );
