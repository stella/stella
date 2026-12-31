import { useState } from "react";

import { UndoIcon } from "@stll/ui/icons";

import { EntryRow } from "@/components/billing/entry-row";
import { EntryRows } from "@/components/billing/entry-row.pending";
import { DecisionButton } from "@/features/time-review/decision-button";

const LONG_WORDS =
  "Reviewed the revised data processing schedule against the master services agreement, marked up clause 7 on sub-processors and clause 11 on audit rights, compared both with the wording agreed for the earlier warehouse contract, and prepared a list of open points for the call with the client and the counterparty's counsel on Thursday, including the notice periods, the liability cap and the return of documents.";
const ENTRIES = [
  { words: LONG_WORDS, figure: "2 hrs" },
  { words: "Call with the client", figure: "1 hr" },
];

/** Recorded work with its actions: words cut to fit, and words that fit. */
export const EntryRowPlayground = () => {
  const [done, setDone] = useState<readonly string[]>([]);
  return (
    <section data-playground-section="entry-row">
      <EntryRows>
        {ENTRIES.map(({ words, figure }) => (
          <EntryRow
            actions={[
              {
                label: "Return",
                icon: <UndoIcon />,
                onClick: () => setDone((current) => [...current, "returned"]),
              },
            ]}
            decision={
              <DecisionButton
                onDecide={() => setDone((current) => [...current, "approved"])}
                variant="outline"
              >
                {`Approve ${figure}`}
              </DecisionButton>
            }
            details={["16 Dec"]}
            figure={figure}
            frame="plain"
            key={figure}
            lines={2}
            title={words}
          />
        ))}
      </EntryRows>
      <output>{done.join(" ")}</output>
    </section>
  );
};
