import { useState } from "react";

import { Result } from "better-result";

/**
 * A field that saves on commit, between the save and the refresh that brings
 * it back. It shows the person's last submitted value until then, so the next
 * edit starts from, and is compared with, what they last chose rather than an
 * older stored value. A refused save returns to the stored value.
 */
export const useSubmittedValue = <TValue extends string | null>(
  stored: TValue,
) => {
  const [submitted, setSubmitted] = useState<{ value: TValue } | null>(null);
  const [inFlight, setInFlight] = useState(0);
  const [delivered, setDelivered] = useState(stored);
  if (delivered !== stored) {
    setDelivered(stored);
    // A value read between two saves is not the last word yet.
    if (inFlight === 0) {
      setSubmitted(null);
    }
  }

  const submit = async (value: TValue, write: () => Promise<unknown>) => {
    const entry = { value };
    setSubmitted(entry);
    setInFlight((count) => count + 1);
    const saved = await Result.tryPromise(write);
    setInFlight((count) => count - 1);
    if (saved.isErr()) {
      // A later submission keeps its own value.
      setSubmitted((current) => (current === entry ? null : current));
    }
    return saved;
  };

  return { value: submitted === null ? stored : submitted.value, submit };
};
