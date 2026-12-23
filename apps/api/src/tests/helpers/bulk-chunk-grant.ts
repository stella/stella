import { panic } from "better-result";

import { defaultConfig } from "@stll/db-load-gate/health";

import {
  type ChunkGrant,
  createChunkGovernor,
} from "@/api/handlers/case-law/ingestion/bulk-load/chunk-governor";

/** More decisions than any test's chunk, one a writer must refuse included. */
const TEST_GRANT_DECISIONS = 100_000;

/** A quiet database's leave to read a chunk, for tests of the chunk alone. */
export const quietChunkGrant = async (): Promise<ChunkGrant> => {
  const admission = await createChunkGovernor({
    governor: {
      readVerdict: async () =>
        await Promise.resolve({ kind: "normal", signals: [] }),
      config: { ...defaultConfig, busyWindows: [] },
      clock: () => 0,
      sleep: async () => {
        await Promise.resolve();
      },
    },
    initialSize: TEST_GRANT_DECISIONS,
    minSize: 1,
    onHold: () => undefined,
  }).admit();
  return admission.type === "run"
    ? admission.grant
    : panic("A quiet database admits a chunk");
};
