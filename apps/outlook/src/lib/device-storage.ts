import { Result } from "better-result";

export type KeyValueStorage = Pick<
  Storage,
  "getItem" | "removeItem" | "setItem"
>;

const isKeyValueStorage = (value: unknown): value is KeyValueStorage =>
  typeof value === "object" &&
  value !== null &&
  "getItem" in value &&
  "setItem" in value &&
  "removeItem" in value;

/** The origin's localStorage, or null where it is missing or blocked. */
export const paneStorage = (): KeyValueStorage | null => {
  const storage = Result.try((): unknown =>
    Reflect.get(globalThis, "localStorage"),
  );
  return Result.isOk(storage) && isKeyValueStorage(storage.value)
    ? storage.value
    : null;
};

/**
 * Outlook on the web partitions an add-in's storage per mailbox host and asks
 * add-ins to prefix keys with `Office.context.partitionKey` when it is set.
 */
export const partitionedStorageKey = (
  key: string,
  partitionKey: string | undefined,
): string => (partitionKey ? `${partitionKey}:${key}` : key);
