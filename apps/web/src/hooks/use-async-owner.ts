import type { StateKey } from "@stll/ui/effects";
import { useIsMounted, useKeyedState, useLatest } from "@stll/ui/effects";

// Capture this render's owner before awaiting. A return to the same key
// starts a new visit. Only the committed visit may update the active UI.
export const useAsyncOwner = (key: StateKey) => {
  const [id] = useKeyedState(key, () => Symbol("async-owner"));
  const latest = useLatest(id);
  const isMounted = useIsMounted();
  return { id, isCurrent: () => isMounted() && latest.current === id };
};
