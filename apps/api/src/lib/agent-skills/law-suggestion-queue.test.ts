import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";

import { rootDb } from "@/api/db/root";
import { initLawSuggestionWorker } from "@/api/lib/agent-skills/law-suggestion-queue";
import {
  flushFailureObservations,
  resetFailureObservationsForTesting,
} from "@/api/lib/observability/failure-shadow";
import { RELEASE_FAILURE_EVENT } from "@/api/lib/observability/release-failure-contract";
import {
  advance,
  fakeBackend,
  settle,
} from "@/api/tests/helpers/fake-queue-backend";
import {
  installRecordingAnalytics,
  installRecordingLogger,
} from "@/api/tests/helpers/recording-telemetry";
import type {
  RecordingAnalytics,
  RecordingLogger,
} from "@/api/tests/helpers/recording-telemetry";

const START_MS = Date.UTC(2098, 1, 1);
const HOUR_MS = 60 * 60_000;
const WAITING_EVENT = "skill_law_suggestion.worker_waiting_for_queue_access";
const SHARED_EVENT = "skill_law_suggestion.worker_error";

describe("the law suggestion worker on a refused queue", () => {
  let analytics: RecordingAnalytics;
  let logs: RecordingLogger;

  beforeEach(() => {
    jest.useFakeTimers({ now: START_MS });
    analytics = installRecordingAnalytics();
    logs = installRecordingLogger();
    resetFailureObservationsForTesting();
  });

  afterEach(() => {
    resetFailureObservationsForTesting();
    logs.restore();
    analytics.restore();
    jest.useRealTimers();
  });

  const errorLines = () =>
    logs.records
      .filter(({ severityText }) => severityText === "ERROR")
      .map(({ message }) => message);

  /** What a release's verdict counts. */
  const releaseFailures = () => {
    flushFailureObservations();
    return analytics.events.filter(
      ({ event }) => event === RELEASE_FAILURE_EVENT,
    );
  };

  test("a missing grant is logged once, and again after a day", async () => {
    const backend = fakeBackend();
    const worker = initLawSuggestionWorker({ db: rootDb }, backend.factory);
    await settle();
    // An hour of retries at the longest wait.
    for (let minute = 0; minute < 60; minute += 1) {
      // db-await-in-loop: the clock moves one retry at a time
      await advance(60_000);
    }
    expect(backend.fetches).toBeGreaterThan(50);
    expect(errorLines()).toEqual([WAITING_EVENT]);

    await advance(22 * HOUR_MS);
    expect(errorLines()).toEqual([WAITING_EVENT]);
    await advance(HOUR_MS);
    expect(errorLines()).toEqual([WAITING_EVENT, WAITING_EVENT]);
    expect(releaseFailures()).toEqual([]);
    await worker.close();
  });

  test("a refused login stays with the shared worker log", async () => {
    const backend = fakeBackend();
    backend.refusal = "NOAUTH Authentication required.";
    const worker = initLawSuggestionWorker({ db: rootDb }, backend.factory);
    await settle();
    expect(errorLines()).toEqual([SHARED_EVENT]);
    expect(releaseFailures()).toMatchObject([
      { properties: { handler: "queue.worker_access" } },
    ]);
    await worker.close();
  });
});
