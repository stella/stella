/**
 * Document work is recorded in PostgreSQL before it is handed to a queue, so a
 * queue that is down may refuse the hand-off but must never hold up the upload,
 * the deletion or the sweep that asked for it. Run with the real clients
 * against a store that takes the connection and never answers.
 */

import { afterAll, expect, test } from "bun:test";

import { settledWithin, waitFor } from "@stll/test-kit";
import { createTestState } from "@stll/test-state";

import { envBase } from "@/api/env-base";
import { toSafeId } from "@/api/lib/branded-types";
import {
  enqueueDocumentDeadlineScout,
  enqueueDocumentDescriptionRun,
  enqueueDocumentProcessingRun,
} from "@/api/lib/document-processing-enqueue";
import { readRepairScanCursor } from "@/api/lib/document-processing-queue";
import { enqueueEntityDeletionCleanup } from "@/api/lib/entity-deletion-cleanup-queue";
import { startFakeValkey } from "@/api/tests/helpers/fake-valkey";

// Each client is built once per process, on its first use, and keeps the
// address it was built with. SOLO_TEST_PATHS gives this file its own process,
// so no other file can have built them first.
const testState = createTestState({ file: import.meta.path, config: envBase });

// Each queue command is given two seconds, and the first one fails.
const SETTLE_BUDGET_MS = 4000;

const runId = toSafeId<"documentProcessingRun">(
  "01930000-0000-7000-8000-000000000001",
);
const cleanupId = toSafeId<"entityDeletionCleanupRequest">(
  "01930000-0000-7000-8000-000000000002",
);

/** A store that takes connections and never answers. */
const silentStore = () => {
  const store = startFakeValkey();
  store.setAnswering(false);
  return store;
};

// Each client is aimed at a store of its own.
const HAND_OFFS = [
  {
    store: silentStore(),
    work: "reading a document",
    handOff: async () => await enqueueDocumentProcessingRun(runId),
  },
  {
    store: silentStore(),
    work: "describing a document",
    handOff: async () => await enqueueDocumentDescriptionRun(runId),
  },
  {
    store: silentStore(),
    work: "scanning a document for deadlines",
    handOff: async () =>
      await enqueueDocumentDeadlineScout({ sourceRunId: runId }),
  },
  {
    store: silentStore(),
    work: "deleting the files of a removed document",
    handOff: async () => await enqueueEntityDeletionCleanup(cleanupId),
  },
  {
    store: silentStore(),
    work: "resuming the repair sweep",
    handOff: async () => await readRepairScanCursor(),
  },
] as const;

afterAll(() => {
  for (const { store } of HAND_OFFS) {
    store.stop();
  }
});

const handOffAll = async () =>
  await settledWithin(
    Promise.all(
      HAND_OFFS.map(async ({ handOff, store, work }) => {
        testState.setConfig("REDIS_URL", store.url);
        const [outcome] = await Promise.allSettled([handOff()]);
        return { outcome: outcome.status, work };
      }),
    ),
    { description: "every hand-off to settle", timeoutMs: SETTLE_BUDGET_MS },
  );

test("a queue store that never answers refuses document work within seconds", async () => {
  const refused = handOffAll();
  // The connection is given up too, so the next hand-off gets a fresh one.
  const abandoned = settledWithin(
    Promise.all(
      HAND_OFFS.map(
        async ({ store, work }) =>
          await waitFor(() => (store.givenUp() > 0 ? true : undefined), {
            description: `${work}: the silent connection is closed`,
            timeoutMs: SETTLE_BUDGET_MS,
          }),
      ),
    ),
    {
      description: "every silent connection to be closed",
      timeoutMs: SETTLE_BUDGET_MS,
    },
  );

  expect(await refused).toEqual(
    HAND_OFFS.map(({ work }) => ({ outcome: "rejected" as const, work })),
  );
  await abandoned;
});
