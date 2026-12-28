import { Temporal } from "temporal-polyfill/full";

/** Wall-clock epoch milliseconds, the unit token lifetimes are counted in. */
export const epochMilliseconds = (): number =>
  Temporal.Now.instant().epochMilliseconds;

/** Milliseconds for measuring how long something took: no change of the phone's date moves them. */
export const monotonicMilliseconds = (): number => performance.now();
