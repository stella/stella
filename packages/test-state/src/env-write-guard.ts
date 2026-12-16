import { panic } from "better-result";

// One per process, registered by a preload once the environment is in place:
// a later fixture write reaches only code that reads `process.env` per call,
// so the check refuses every key it does not know such a reader for. This
// module imports nothing from `bun:test`: plain `bun --preload` scripts load
// the same preload that registers it.
let envWriteCheck: ((key: string) => void) | undefined;

/**
 * Checks every fixture write to `process.env` (`Bun.env` is the same object)
 * before it is made, whichever helper makes it.
 */
export const guardEnvWrites = (check: (key: string) => void) => {
  if (envWriteCheck !== undefined) {
    panic("Register one environment write guard per process");
  }
  envWriteCheck = check;
};

/** Whether the preload that puts the test environment in place has run. */
export const envWritesAreGuarded = (): boolean => envWriteCheck !== undefined;

/** Runs the registered check before a fixture writes `key`. */
export const checkEnvWrite = (key: string) => {
  envWriteCheck?.(key);
};
