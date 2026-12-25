/**
 * Whether text recognition is offered is read from the worker's leases on
 * every page that asks. The client behind it lives as long as the process, so
 * neither a store that hangs nor one that dropped the connection may leave the
 * answer wrong for good.
 */

import { afterAll, beforeEach, expect, test } from "bun:test";

import { settledWithin, waitFor } from "@stll/test-kit";
import { createTestState } from "@stll/test-state";

import { envBase } from "@/api/env-base";
import { getDocumentOcrAvailability } from "@/api/lib/document-processing-readiness";
import { startFakeValkey } from "@/api/tests/helpers/fake-valkey";

// Both leases are held, so every answered read says the worker is live.
const store = startFakeValkey({
  replies: { MGET: "*2\r\n$5\r\nready\r\n$5\r\nready\r\n" },
});

// The reader is built once per process, on its first use. SOLO_TEST_PATHS
// gives this file its own process, so no other file can have built it first.
const testState = createTestState({ file: import.meta.path, config: envBase });

// One read is given two seconds.
const SETTLE_BUDGET_MS = 4000;

beforeEach(() => {
  testState.setConfig("REDIS_URL", store.url);
  store.setAnswering(true);
});

afterAll(() => {
  store.stop();
});

const answer = async () =>
  await settledWithin(getDocumentOcrAvailability(), {
    description: "the availability answer",
    timeoutMs: SETTLE_BUDGET_MS,
  });

const waitUntilLive = async () =>
  await waitFor(
    async () => ((await answer()).type === "live" ? true : undefined),
    { description: "the worker reads as live", timeoutMs: SETTLE_BUDGET_MS },
  );

test("a store that stops answering reads as unavailable in time, and is used again once it answers", async () => {
  await waitUntilLive();
  store.setAnswering(false);
  store.disconnect();
  const before = store.accepted();
  // The reader has to come back for a new connection, and gets no answer.
  await waitFor(
    async () => {
      expect(await answer()).toEqual({ type: "unconfigured" });
      return store.accepted() > before ? true : undefined;
    },
    { description: "a silent connection", timeoutMs: SETTLE_BUDGET_MS },
  );

  store.setAnswering(true);

  await waitUntilLive();
});

test("a store that falls silent on an open connection reads as unavailable in time", async () => {
  await waitUntilLive();
  const before = store.accepted();
  store.setAnswering(false);

  expect(await answer()).toEqual({ type: "unconfigured" });
  // The question went out on the connection that had answered before.
  expect(store.accepted()).toBe(before);

  store.disconnect();
});

test("a reader whose connection was closed answers again", async () => {
  await waitUntilLive();
  const before = store.accepted();

  store.disconnect();

  await waitFor(() => (store.accepted() > before ? true : undefined), {
    description: "a new connection",
    timeoutMs: SETTLE_BUDGET_MS,
  });
  await waitUntilLive();
});
