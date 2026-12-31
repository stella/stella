import { Result } from "better-result";
import { describe, expect, spyOn, test } from "bun:test";

import { observePublisherDocumentFetch } from "@stll/case-law-ingestion-core/document-stage-observation";
import {
  decodeSourceRawEnvelope,
  encodeSourceRawEnvelope,
  PUBLISHER_REQUEST,
} from "@stll/case-law-ingestion-core/ingestion-types";
import type { SyncPage } from "@stll/case-law-ingestion-core/ingestion-types";
import { PUBLISHER_FIELD_COVERAGE_EVENT } from "@stll/case-law-ingestion-core/publisher-field-coverage";
import { defineSourceAdapter } from "@stll/case-law-ingestion-core/source-adapter-definition";
import {
  DOCUMENT_FETCH_EVENT,
  type DocumentStageObservation,
} from "@stll/legal-atlas/document-fetch-diagnostics";
import { rejectionOf } from "@stll/property-testing/rejection";

import {
  listAdapters,
  listDocumentStageAdapters,
} from "@/api/handlers/case-law/ingestion/adapters/adapter-registry";
import { plKioAdapter } from "@/api/handlers/case-law/ingestion/adapters/pl-kio";
import { AdapterFetchError } from "@/api/lib/errors/tagged-errors";
import { exceptionFingerprint } from "@/api/lib/observability/exception-fingerprint";
import { getExceptionScope } from "@/api/lib/observability/exception-scope";
import { readEvidence } from "@/api/lib/observability/failure-evidence";
import { logger } from "@/api/lib/observability/logger";
import { plKioFixture } from "@/api/tests/helpers/case-law-enrolled-fixtures";

defineSourceAdapter({
  ...plKioAdapter,
  // @ts-expect-error PL KIO's manifest requires inline document fetching.
  documentStage: "deferred",
});

test("publisher drift is retained and counted through live page and reconciliation entrypoints", async () => {
  const decision = await plKioFixture().buildDecision();
  const parts = decodeSourceRawEnvelope(decision.sourceRaw ?? "");
  if (parts?.["detail"] === undefined) {
    throw new TypeError("PL KIO fixture must retain its publisher detail page");
  }
  const sourceRaw = encodeSourceRawEnvelope({
    ...parts,
    detail: parts["detail"].replace(
      '<div class="details-metrics">',
      '<div class="details-metrics"><p><label>Publisher added field</label><br />Retain this value</p>',
    ),
  });
  expect(sourceRaw).not.toBe(decision.sourceRaw);
  const observed = { ...decision, sourceRaw };
  const observedParts = decodeSourceRawEnvelope(sourceRaw);
  expect(observedParts).not.toBeNull();
  expect(
    await plKioAdapter.sourceFields.listSourceFields(observedParts ?? {}),
  ).toContain("Publisher added field");
  const page = Result.ok<SyncPage, AdapterFetchError>({
    decisions: [observed],
    nextCursor: null,
    publisherRequest: PUBLISHER_REQUEST.ANSWERED,
  });
  const built = { type: "built", decision: observed } as const;
  const adapter = defineSourceAdapter({
    ...plKioAdapter,
    fetchPage: async () => page,
    reconciliation: {
      ...plKioAdapter.reconciliation,
      buildDecision: async () => built,
      createSliceBuildDecision: () => async () => built,
    },
  });
  const report = spyOn(logger, "error").mockImplementation(() => {});
  try {
    expect(await adapter.fetchPage(null, {})).toBe(page);
    expect(await adapter.reconciliation.buildDecision({})).toBe(built);
    expect(await adapter.reconciliation.createSliceBuildDecision()()).toBe(
      built,
    );
    expect(observed.sourceRaw).toBe(sourceRaw);
    expect(report.mock.calls).toEqual(
      Array.from({ length: 3 }, () => [
        PUBLISHER_FIELD_COVERAGE_EVENT.UNMAPPED,
        {
          adapterKey: plKioAdapter.key,
          recordCount: 1,
          unmappedFieldCount: 1,
          sourceDocumentId: decision.sourceDocumentId,
          unmappedFields: ["<label:21>"],
          retainedRaw: true,
        },
      ]),
    );
  } finally {
    report.mockRestore();
  }
});

describe("registered document stages", () => {
  test("the document-stage census is derived from the entire adapter registry", () => {
    expect(listDocumentStageAdapters()).toEqual(
      listAdapters().map(({ key, documentStage }) => ({ key, documentStage })),
    );
    expect(
      new Set(listDocumentStageAdapters().map(({ key }) => key)).size,
    ).toBe(listAdapters().length);
    for (const { documentStage } of listDocumentStageAdapters()) {
      expect(["inline", "deferred"]).toContain(documentStage);
    }
  });

  test("every registered stage emits source-bound windows and typed document failures", async () => {
    for (const adapter of listAdapters()) {
      const observations: DocumentStageObservation[] = [];
      const page = Result.err(
        new AdapterFetchError({
          adapterKey: adapter.key,
          cursor: null,
          message: "fixture",
          httpStatus: 429,
        }),
      );
      expect(
        await adapter.observeDocumentStage({
          now: () => 0,
          observe: (observation) => {
            observations.push(observation);
          },
          fetchPage: async () => {
            await observePublisherDocumentFetch({
              source: adapter.key,
              fetch: async () => new Response(null, { status: 429 }),
            });
            return page;
          },
        }),
      ).toBe(page);
      expect(observations).toEqual([
        {
          event: DOCUMENT_FETCH_EVENT.fetchOutcome,
          source: adapter.key,
          outcome: "rate_limited",
          http_status: 429,
        },
        {
          event: DOCUMENT_FETCH_EVENT.window,
          aggregation: "page",
          source: adapter.key,
          backlog: 1,
          attempted: 1,
          filled: 0,
          failed: 1,
          window_seconds: 0,
        },
      ]);
    }
  });

  test("the factory wires its page entrypoint through the registered stage observer", async () => {
    for (const registered of listAdapters()) {
      const observations: DocumentStageObservation[] = [];
      const page = Result.ok({
        decisions: [],
        publisherRequest: PUBLISHER_REQUEST.ANSWERED,
        nextCursor: null,
      });
      const adapter = defineSourceAdapter({
        ...registered,
        fetchPage: async () => {
          await observePublisherDocumentFetch({
            source: registered.key,
            fetch: async () => new Response(null, { status: 503 }),
          });
          return page;
        },
      });
      expect(
        await adapter.fetchPage(null, {}, undefined, (event) => {
          observations.push(event);
        }),
      ).toBe(page);
      expect(observations).toHaveLength(2);
      expect(observations.at(0)).toEqual({
        event: DOCUMENT_FETCH_EVENT.fetchOutcome,
        source: registered.key,
        outcome: "http_5xx",
        http_status: 503,
      });
      expect(observations.at(-1)).toMatchObject({
        event: DOCUMENT_FETCH_EVENT.window,
        aggregation: "page",
        source: registered.key,
        failed: 1,
        filled: 0,
      });
    }
  });
});

test("adapter ownership scopes nested count and factory-created builder failures separately", async () => {
  const fingerprints: string[] = [];
  const sources = listAdapters().slice(0, 2);
  expect(sources).toHaveLength(2);
  for (const registered of sources) {
    const recordNestedFailure = () => {
      const scope = getExceptionScope();
      expect(scope).toEqual({ type: "ingestion", adapterKey: registered.key });
      if (scope !== undefined) {
        fingerprints.push(
          exceptionFingerprint(readEvidence(new Error("private")), {
            fingerprintKey: "shared.recordNestedFailure",
            scope,
          }),
        );
      }
    };
    const adapter = defineSourceAdapter({
      ...registered,
      getTotalCount: async () => {
        await Promise.resolve();
        recordNestedFailure();
        return { type: "no-count-endpoint" };
      },
      reconciliation: {
        ...registered.reconciliation,
        createSliceBuildDecision: () => async (_payload: unknown) => {
          await Promise.resolve();
          recordNestedFailure();
          return { type: "unkeyable" };
        },
      },
    });
    await adapter.getTotalCount(new AbortController().signal);
    const build = adapter.reconciliation.createSliceBuildDecision();
    expect(build).toBeDefined();
    await build({});
    expect(getExceptionScope()).toBeUndefined();
  }
  expect(fingerprints).toHaveLength(4);
  expect(new Set(fingerprints).size).toBe(2);
});

test("scoped adapter callbacks preserve receivers, arguments and rejections while awaiting coverage", async () => {
  const outcome = { type: "unkeyable" } as const;
  const pending = Promise.withResolvers<typeof outcome>();
  const signal = new AbortController().signal;
  const payload = {};
  let expectedCountReceiver: unknown = null;
  let expectedFactoryReceiver: unknown = null;
  let expectedBuildReceiver: unknown;
  // oxlint-disable-next-line typescript/promise-function-async -- async would wrap the pending promise and break this exact identity contract
  const build = function (
    this: unknown,
    value: unknown,
    receivedSignal?: AbortSignal,
  ) {
    expect(this).toBe(expectedBuildReceiver);
    expect(value).toBe(payload);
    expect(receivedSignal).toBe(signal);
    expect(getExceptionScope()).toEqual({
      type: "ingestion",
      adapterKey: plKioAdapter.key,
    });
    return pending.promise;
  };
  const adapter = defineSourceAdapter({
    ...plKioAdapter,
    async getTotalCount(this: unknown, receivedSignal) {
      expect(this).toBe(expectedCountReceiver);
      expect(receivedSignal).toBe(signal);
      return { type: "no-count-endpoint" };
    },
    reconciliation: {
      ...plKioAdapter.reconciliation,
      buildDecision: build,
      createSliceBuildDecision(this: unknown) {
        expect(this).toBe(expectedFactoryReceiver);
        return build;
      },
    },
  });
  expectedCountReceiver = adapter;
  expectedFactoryReceiver = adapter.reconciliation;
  expectedBuildReceiver = adapter.reconciliation;
  await adapter.getTotalCount(signal);
  const returned = adapter.reconciliation.buildDecision(
    payload,
    signal,
  ) satisfies Promise<typeof outcome>;
  expect(returned).not.toBe(pending.promise);
  const created = adapter.reconciliation.createSliceBuildDecision();
  const receiver = {};
  expectedBuildReceiver = receiver;
  const factoryReturned = created.call(receiver, payload, signal);
  expect(factoryReturned).not.toBe(pending.promise);
  const failure = new TypeError("fixture callback failure");
  const rejected = rejectionOf(returned);
  const factoryRejected = rejectionOf(factoryReturned);
  pending.reject(failure);
  expect(await rejected).toBe(failure);
  expect(await factoryRejected).toBe(failure);
  expect(getExceptionScope()).toBeUndefined();
});

describe("a page fetch that throws", () => {
  const throwing = (cause: Error) =>
    defineSourceAdapter({
      ...plKioAdapter,
      fetchPage: async () => await Promise.reject(cause),
    });

  test("keeps the cause's words in the failure a cycle stores", async () => {
    const result = await throwing(
      new TypeError("fetch failed: socket closed"),
    ).fetchPage(null, {});

    expect(Result.isError(result) && result.error.message).toBe(
      "Adapter page fetch failed: fetch failed: socket closed",
    );
  });

  test("keeps a thrown adapter failure as it was raised", async () => {
    const refusal = new AdapterFetchError({
      adapterKey: plKioAdapter.key,
      cursor: null,
      message: "publisher refused",
      httpStatus: 403,
    });

    const result = await throwing(refusal).fetchPage(null, {});

    expect(Result.isError(result) && result.error).toBe(refusal);
  });
});
