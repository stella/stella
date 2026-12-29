import { createRoot } from "react-dom/client";

import { panic } from "better-result";

import { BidiText } from "../bidi-text";
import { DottedDetail } from "../dotted-detail";
import { TruncatedText } from "../truncated-text";

/** Names without a place to break a line, one per kind of text. */
const LONG_NAMES = {
  latin: `${"agreement".repeat(16)}.docx`,
  arabic: `${"اتفاقية".repeat(20)}.docx`,
  address: `documents.example.com${"_annex".repeat(24)}`,
};

const DottedDetailFixture = () => (
  <main className="flex flex-col items-start gap-4 p-4">
    <p>
      Legal sentence,{" "}
      <DottedDetail detail="Synthetic detail." title="Written by AI">
        written by AI
      </DottedDetail>
    </p>
    <p className="wrap-break-word w-16" data-testid="narrow">
      <DottedDetail detail="Synthetic detail." title="Completeness">
        Completenessofallrecords
      </DottedDetail>
    </p>
    {Object.entries(LONG_NAMES).map(([script, name]) => (
      <p className="w-full" data-testid={`long-${script}`} key={script}>
        <DottedDetail detail={name} title={<BidiText>{name}</BidiText>}>
          <TruncatedText
            className="block"
            hint={false}
            render={<BidiText />}
          >
            {name}
          </TruncatedText>
        </DottedDetail>
      </p>
    ))}
  </main>
);

const root = document.querySelector("#root");
if (root === null) {
  panic("Missing dotted detail fixture root");
}
createRoot(root).render(<DottedDetailFixture />);
