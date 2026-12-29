import type { ReactNode } from "react";

import { BidiText } from "@stll/ui/bidi-text";
import { DOTTED_DETAIL_RULE_CLASS } from "@stll/ui/dotted-detail";

import { useReaderMessages } from "./reader-adapters";
import type { UnresolvedCitationAnchorSource } from "./reader-types";
import { ReferencePeek } from "./reference-peek";

/**
 * A citation of a decision stella does not hold. The text stays as the court
 * wrote it, marked so the reader can peek at what it names and learn that
 * there is no decision to open yet.
 */
export const UnresolvedCitation = ({
  children,
  citation,
}: {
  children: ReactNode;
  citation: UnresolvedCitationAnchorSource;
}) => {
  const messages = useReaderMessages();
  return (
    <ReferencePeek
      body={
        <BidiText as="span" className="text-muted-foreground text-xs">
          {messages["caseLaw.citation.notInStella"]}
        </BidiText>
      }
      header={{ primary: citation.citationText, meta: [] }}
      target={{ kind: "unresolvedCitation", actions: {} }}
      trigger={{
        type: "text",
        element: (
          <span
            className={DOTTED_DETAIL_RULE_CLASS}
            data-unresolved-citation={citation.id}
          />
        ),
      }}
    >
      {children}
    </ReferencePeek>
  );
};
