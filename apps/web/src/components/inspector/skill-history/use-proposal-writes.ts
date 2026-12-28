import { useState } from "react";

import { panic } from "better-result";

// A proposal's summary and status are saved as they are typed. Each write
// follows the one before it, so only a change by somebody else refuses it.
const proposalWrites = (initial: string | undefined) => {
  let base = initial;
  let tail = Promise.resolve();
  return async <T extends { updatedAt: string } | null>(
    send: (expectedUpdatedAt: string) => Promise<T>,
    expectedUpdatedAt?: string,
  ) => {
    const previous = tail;
    const turn = Promise.withResolvers<undefined>();
    tail = turn.promise;
    await previous;
    try {
      const expected =
        expectedUpdatedAt ??
        base ??
        panic("Proposal write before initial read");
      const result = await send(expected);
      if (
        result !== null &&
        (expectedUpdatedAt === undefined || expectedUpdatedAt === base)
      ) {
        base = result.updatedAt;
      }
      return result;
    } finally {
      turn.resolve(undefined);
    }
  };
};

/** The writes to one proposal, in the order they were made. */
export const useProposalWrites = (id: string, initial: string | undefined) => {
  const key = initial === undefined ? undefined : id;
  const [writes, setWrites] = useState(() => ({
    run: proposalWrites(initial),
  }));
  const [previous, setPrevious] = useState(key);
  if (previous !== key) {
    setPrevious(key);
    const next = { run: proposalWrites(initial) };
    setWrites(next);
    return next.run;
  }
  return writes.run;
};
