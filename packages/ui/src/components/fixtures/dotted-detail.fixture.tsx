import { createRoot } from "react-dom/client";

import { panic } from "better-result";

import { DottedDetail } from "../dotted-detail";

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
  </main>
);

const root = document.querySelector("#root");
if (root === null) {
  panic("Missing dotted detail fixture root");
}
createRoot(root).render(<DottedDetailFixture />);
