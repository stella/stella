import type { KeyValueStorage } from "@/lib/device-storage";

/** A device's storage that starts empty; `overrides` make it refuse. */
export const memoryStorage = (
  overrides: Partial<KeyValueStorage> = {},
): KeyValueStorage & { values: Map<string, string> } => {
  const values = new Map<string, string>();
  return {
    getItem: (key) => values.get(key) ?? null,
    removeItem: (key) => {
      values.delete(key);
    },
    setItem: (key, value) => {
      values.set(key, value);
    },
    values,
    ...overrides,
  };
};
