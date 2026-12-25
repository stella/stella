/**
 * What the processing worker does when it starts. It always takes documents
 * that carry their own text; it announces text recognition, which the app then
 * offers to members, only where the recognition models are installed.
 */

import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";

import { waitFor } from "@stll/test-kit";
import { createTestState } from "@stll/test-state";

import { envBase } from "@/api/env-base";
import { envDocumentProcessingWorker } from "@/api/env-document-processing-worker";
import { initDocumentProcessingWorker } from "@/api/lib/document-processing-queue";
import {
  createLazyRedisClient,
  createRedisClient,
} from "@/api/lib/redis-client";
import { startFakeValkey } from "@/api/tests/helpers/fake-valkey";
import { executeRowsDatabase } from "@/api/tests/helpers/pglite-rows-scoped-db";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const testState = createTestState({
  file: import.meta.path,
  config: envDocumentProcessingWorker,
});

let testDb: TestDatabase;
let store: ReturnType<typeof startFakeValkey>;
let worker: ReturnType<typeof initDocumentProcessingWorker>;

// timeout: starting the test database initializes the PGlite schema
testState.beforeAll(async () => {
  testDb = await getTestDb();
}, 120_000);

beforeEach(() => {
  store = startFakeValkey();
  testState.forConfig(envBase).setConfig("REDIS_URL", store.url);
});

afterEach(async () => {
  await worker.close();
  store.stop();
});

afterAll(async () => {
  await releaseTestDb();
});

const start = (modelDirectory: string | undefined) => {
  testState.setConfig("DOCUMENT_OCR_MODEL_DIR", modelDirectory);
  worker = initDocumentProcessingWorker({ db: executeRowsDatabase(testDb) });
};

/** Leases written so far that say text recognition is available. */
const announced = () =>
  new Set(
    store.commands
      .filter(
        ([name, key]) => name === "SET" && key?.startsWith("ocr-readiness:"),
      )
      .map(([, key]) => key ?? ""),
  );

/**
 * The worker decides whether to announce before it waits for documents, and
 * announces on a connection of its own. A connection opened after that is
 * accepted later, and its second question is sent only once the first is
 * answered, so by then any announcement has reached the store.
 */
const anAnnouncementWouldHaveArrived = async () => {
  await waitsForDocuments();
  const later = createLazyRedisClient(() =>
    createRedisClient({ storeClass: "cache" }),
  );
  try {
    const client = await later.ready();
    await client.send("PING", ["first"]);
    await client.send("PING", ["second"]);
  } finally {
    later.close();
  }
};

/** The worker is blocked on its queue, ready for the next document. */
const waitsForDocuments = async () =>
  await waitFor(
    () =>
      store.commands.some(
        ([name, key]) =>
          name === "BZPOPMIN" && key === "bull:document-processing:marker",
      )
        ? true
        : undefined,
    { description: "the worker to wait for documents" },
  );

test("with the recognition models it takes documents and announces text recognition", async () => {
  start("/opt/ocr-models");

  // Nothing waits for the leases themselves, so this also shows that the
  // wait is long enough for the test below.
  await anAnnouncementWouldHaveArrived();

  expect(announced()).toEqual(
    new Set([
      "ocr-readiness:{ocr-worker}:batch-v1",
      "ocr-readiness:{ocr-worker}:v1",
    ]),
  );
});

test("without them it takes documents all the same and announces nothing", async () => {
  start(undefined);

  await anAnnouncementWouldHaveArrived();

  expect(announced()).toEqual(new Set());
});
