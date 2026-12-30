import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { containPayloadUnavailable } from "@/api/handlers/case-law/decisions/get";
import { readServedDecisionText } from "@/api/handlers/case-law/decisions/served-text";
import { createSafeId } from "@/api/lib/branded-types";
import { readCorpusText } from "@/api/lib/legal-search/corpus-storage";
import {
  openRequestContext,
  runWithRequestIdScope,
} from "@/api/lib/observability/request-context";
import {
  resetMetricLineSinkForTesting,
  setMetricLineSinkForTesting,
} from "@/api/lib/observability/request-metrics";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import {
  installRecordingAnalytics,
  installRecordingLogger,
} from "@/api/tests/helpers/recording-telemetry";

const TEXT_KEY = "corpus/decision/text.zst";
const decisionId = createSafeId<"caseLawDecision">();

let store: FakeS3;
let logs: ReturnType<typeof installRecordingLogger>;
let analytics: ReturnType<typeof installRecordingAnalytics>;
let metrics: string[];

beforeEach(() => {
  store = startFakeS3();
  logs = installRecordingLogger();
  analytics = installRecordingAnalytics();
  metrics = [];
  setMetricLineSinkForTesting((line) => {
    metrics.push(line);
  });
});

afterEach(() => {
  resetMetricLineSinkForTesting();
  analytics.restore();
  logs.restore();
  store.stop();
});

/** Reads a decision whose row has no copy of its own, inside a request. */
const readStoredText = async () =>
  await runWithRequestIdScope(async () => {
    openRequestContext(
      undefined,
      new Request("https://api.example.test/decision"),
    );
    return await containPayloadUnavailable(
      async () =>
        await readServedDecisionText({
          availability: { redactedAt: null, textWithdrawnAt: null },
          textS3Key: TEXT_KEY,
          contentHash: "content-hash",
          decisionId,
          corpusReadEnabled: true,
          readStore: async () =>
            await readCorpusText(TEXT_KEY, {
              readTombstones: async () =>
                await Promise.resolve(new Set<string>()),
            }),
          readRow: async () => await Promise.resolve(null),
        }),
      decisionId,
    );
  });

const transientFailures = () =>
  metrics
    .map((line): unknown => JSON.parse(line))
    .filter(
      (record) =>
        typeof record === "object" &&
        record !== null &&
        "RequestTransientFailures" in record,
    );

describe("decision text the corpus store does not return", () => {
  test.each([
    { code: "InternalError", status: 500 },
    { code: "SlowDown", status: 503 },
  ])("a $status answer is transient", async ({ code, status }) => {
    const failure = store.failNext({
      method: "GET",
      key: TEXT_KEY,
      code,
      status,
    });

    expect(await readStoredText()).toEqual({
      payload: null,
      unavailable: true,
    });

    expect(failure.triggered).toBe(true);
    expect(analytics.exceptions()).toEqual([]);
    expect(transientFailures()).toEqual([
      expect.objectContaining({
        sink: "case_law.decision.corpus_store_unavailable",
        reason: "upstream_unavailable",
      }),
    ]);
  });

  test.each([
    { name: "a refused read", failure: { code: "AccessDenied", status: 403 } },
    { name: "an absent object", failure: null },
  ])("$name is a defect", async ({ failure }) => {
    if (failure !== null) {
      store.failNext({ method: "GET", key: TEXT_KEY, ...failure });
    }

    expect(await readStoredText()).toEqual({
      payload: null,
      unavailable: true,
    });

    expect(analytics.exceptions()).toHaveLength(1);
    expect(transientFailures()).toEqual([]);
  });
});
