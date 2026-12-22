import { panic } from "better-result";

type DrainSlot = {
  readonly ticket: { readonly completion: Promise<void> };
  readonly finish: { resolve: () => void; reject: (error: unknown) => void };
};

type DrainState =
  | { type: "idle" }
  | { type: "running"; current: DrainSlot; pending: DrainSlot | null };

type DrainSettlement =
  { type: "fulfilled" } | { type: "rejected"; error: unknown };

type CoalescedDrainOptions = {
  readonly onSettlementFailure?: (error: unknown) => void;
};

const rethrowSettlementFailure = (error: unknown) => {
  queueMicrotask(() => {
    panic("Drain settlement failed", error);
  });
};

const createSlot = (): DrainSlot => {
  // The minimum desktop WebView requires the constructor form.
  let finish: DrainSlot["finish"] | undefined;
  const completion = new Promise<void>((resolve, reject) => {
    finish = { resolve, reject };
  });
  return {
    ticket: { completion },
    finish: finish ?? panic("Promise executor did not run synchronously"),
  };
};

/**
 * One running operation and one coalesced rerun. Background requests can ignore
 * their ticket without attaching a reaction; explicit callers await the exact
 * ticket they received, so later requests cannot extend their wait.
 *
 * The operation owns expected failure reporting. An unexpected rejection rejects
 * its ticket while allowing the pending operation to run.
 */
export const createCoalescedDrain = (
  run: () => Promise<void>,
  {
    onSettlementFailure = rethrowSettlementFailure,
  }: CoalescedDrainOptions = {},
) => {
  let state: DrainState = { type: "idle" };

  const start = (slot: DrainSlot) => {
    const settle = (outcome: DrainSettlement) => {
      if (state.type !== "running" || state.current !== slot) {
        panic("Only the running drain can settle its ticket");
      }
      const next = state.pending;
      state =
        next === null
          ? { type: "idle" }
          : { type: "running", current: next, pending: null };
      switch (outcome.type) {
        case "fulfilled":
          slot.finish.resolve();
          break;
        case "rejected":
          slot.finish.reject(outcome.error);
          break;
        default:
          panic("Unknown drain settlement", outcome satisfies never);
      }
      if (next !== null) {
        start(next);
      }
    };

    // Convert work failures before the terminal ticket bridge, so an invariant
    // failure in settle cannot trigger a second settlement.
    Promise.resolve()
      .then(run)
      .then(() => ({ type: "fulfilled" }) as const)
      .catch((error: unknown) => ({ type: "rejected", error }) as const)
      .then(settle)
      .catch(onSettlementFailure);
  };

  return () => {
    if (state.type === "running") {
      state.pending ??= createSlot();
      return state.pending.ticket;
    }
    const current = createSlot();
    state = { type: "running", current, pending: null };
    start(current);
    return current.ticket;
  };
};
