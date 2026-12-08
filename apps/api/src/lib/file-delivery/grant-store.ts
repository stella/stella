import { panic } from "better-result";

import { NODE_ENV, readRuntimeMode } from "@stll/runtime-mode";

/**
 * Where sealed file delivery grants wait for their link to be redeemed. A
 * slot is the SHA-256 of the link's token, so the store never holds a
 * redeemable link; a grant reads back until its TTL ends.
 */
export type FileDeliveryGrantStore = {
  write: (slot: string, sealed: string, ttlMs: number) => Promise<void>;
  read: (slot: string) => Promise<string | null>;
};

let hermeticStore: FileDeliveryGrantStore | undefined;

/** Test processes without a shared Valkey keep grants in memory instead. */
export const installHermeticFileDeliveryGrantStore = (
  store: FileDeliveryGrantStore,
): void => {
  if (readRuntimeMode().nodeEnv !== NODE_ENV.test) {
    panic("Only a test process installs the file delivery grant store");
  }
  hermeticStore = store;
};

/** The store a test process installed, if any. */
export const installedFileDeliveryGrantStore = ():
  FileDeliveryGrantStore | undefined => hermeticStore;
