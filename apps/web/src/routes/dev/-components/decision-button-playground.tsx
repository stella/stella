import { useState } from "react";

import { DecisionButton } from "@/features/time-review/decision-button";

const ENTRIES = [1, 2, 3];

/**
 * Entries waiting for a decision, as an approval page lists them: a decided
 * one leaves at once and the next moves under the pointer.
 */
export const DecisionButtonPlayground = () => {
  const [decided, setDecided] = useState<readonly number[]>([]);
  return (
    <section data-playground-section="decision-button">
      <ul>
        {ENTRIES.filter((entry) => !decided.includes(entry)).map((entry) => (
          <li className="flex h-14 items-center" key={entry}>
            <DecisionButton
              onDecide={() => setDecided((current) => [...current, entry])}
              variant="outline"
            >
              {`Entry ${entry}`}
            </DecisionButton>
          </li>
        ))}
      </ul>
      <output>{decided.join(" ")}</output>
    </section>
  );
};
