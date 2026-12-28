import { Result } from "better-result";

import {
  type KeyValueStorage,
  partitionedStorageKey,
} from "@/lib/device-storage";

const STORAGE_KEY = "stella.outlook.started.v1";
const STARTED = "1";

/** `unknown` where the device cannot say, or cannot remember the answer. */
export type PaneStart = "first" | "later" | "unknown";

/**
 * Whether the pane has been open on this device before, and remembers that it
 * has now. A start counts as first only once that is stored: what shows once
 * would otherwise show on every start.
 */
export const recordPaneStart = ({
  partitionKey,
  storage,
}: {
  readonly partitionKey: string | undefined;
  readonly storage: KeyValueStorage | null;
}): PaneStart => {
  if (storage === null) {
    return "unknown";
  }
  const key = partitionedStorageKey(STORAGE_KEY, partitionKey);
  return Result.try((): PaneStart => {
    if (storage.getItem(key) !== null) {
      return "later";
    }
    storage.setItem(key, STARTED);
    return storage.getItem(key) === STARTED ? "first" : "unknown";
  }).unwrapOr("unknown");
};
