import { useState } from "react";

/** A read that has its value, or the view of the one still missing. */
export type HoldableRead<TValue, TView> =
  { type: "settled"; value: TValue } | { type: "waiting"; view: TView };

/**
 * Keeps what a surface shows once it has shown something: a read that waits
 * again answers with the last value settled for the same `key`. It is
 * `waiting` only until the first value of that key, so a surface that draws
 * its loading view for `waiting` never takes its content, or an editor open
 * in it, off the page for a later read.
 *
 * Values are compared by identity: pass a primitive, or a query's own data,
 * never an object built during render.
 */
export const useHeldRead = <TValue extends string | object, TView>(
  key: string,
  read: HoldableRead<TValue, TView>,
): HoldableRead<TValue, TView> => {
  const [heldKey, setHeldKey] = useState<string | null>(null);
  const [heldValue, setHeldValue] = useState<TValue | null>(null);
  if (read.type === "settled") {
    if (heldKey !== key) {
      setHeldKey(key);
    }
    if (heldValue !== read.value) {
      setHeldValue(read.value);
    }
    return read;
  }
  return heldKey === key && heldValue !== null
    ? { type: "settled", value: heldValue }
    : read;
};
