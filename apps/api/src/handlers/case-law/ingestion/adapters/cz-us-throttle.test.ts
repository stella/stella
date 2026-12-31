import { Result } from "better-result";
import { afterEach, describe, expect, mock, test } from "bun:test";

import { NALUS_DAILY_REQUEST_LIMIT } from "@stll/case-law-adapters/publisher-policy";
import { withDocumentStageWindow } from "@stll/case-law-ingestion-core/document-stage-observation";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import { PUBLISHER_REQUEST } from "@stll/case-law-ingestion-core/ingestion-types";
import {
  DOCUMENT_FETCH_EVENT,
  type DocumentStageObservation,
} from "@stll/legal-atlas/document-fetch-diagnostics";
import { INGESTION_STOP_KIND } from "@stll/legal-atlas/ingestion-cycle";
import { DAY_IN_MS } from "@stll/time";

import {
  createNalusFetch,
  NALUS_REQUEST_INTERVAL_MS,
  NalusRateLimitedError,
} from "@/api/handlers/case-law/ingestion/adapters/cz-us-throttle";
import {
  publisherGateKeys,
  registerSharedPublisherGate,
} from "@/api/handlers/case-law/ingestion/adapters/publisher-request-gate";
import { isReadRefusal } from "@/api/lib/errors/read-outcome";
import { AdapterFetchError } from "@/api/lib/errors/tagged-errors";
import { rejectionOf } from "@/api/tests/helpers/case-law-adapter-test-utils";
import { createTestFetch } from "@/api/tests/helpers/test-fetch";
import { asFetchMock } from "@/api/tests/helpers/test-tool-set";

registerSharedPublisherGate();

const testFetchState = createTestFetch();

type GateTrace = {
  reservations: string[][];
  sleeps: number[];
};

const gatedFetch = (): {
  fetchNalus: ReturnType<typeof createNalusFetch>;
  trace: GateTrace;
} => {
  const trace: GateTrace = { reservations: [], sleeps: [] };
  return {
    fetchNalus: createNalusFetch({
      redis: () => ({
        send: async (_command, args) => {
          trace.reservations.push(args);
          return 0;
        },
      }),
      sleep: async (durationMs) => {
        trace.sleeps.push(durationMs);
      },
    }),
    trace,
  };
};

describe("the NALUS publisher budget", () => {
  afterEach(() => {
    testFetchState.restore();
  });

  test.each([401, 403, 451])(
    "HTTP %i returns a typed refusal result",
    async (status) => {
      testFetchState.set(
        asFetchMock(async () => new Response(null, { status })),
      );
      const { fetchNalus, trace } = gatedFetch();
      const result = await fetchNalus(
        "https://nalus.usoud.cz/Search/GetText.aspx?sz=fixture",
        { fetchStage: "listing" },
      );
      expect(result.isErr()).toBe(true);
      if (result.isErr()) {
        expect(result.error).toBeInstanceOf(AdapterFetchError);
        expect(isReadRefusal(result.error.cause)).toBe(true);
        expect(result.error.cause).toMatchObject({
          type: "refused",
          scope: "source",
          status,
        });
        if (result.error instanceof AdapterFetchError) {
          expect(result.error.stopKind).toBe(
            INGESTION_STOP_KIND.PUBLISHER_REFUSAL,
          );
          expect(result.error.httpStatus).toBe(status);
        }
      }
      expect(trace.reservations).toHaveLength(1);
    },
  );

  test("document requests emit typed publisher refusals while listing requests stay outside document accounting", async () => {
    for (const fetchStage of ["document", "listing"] as const) {
      const observations: DocumentStageObservation[] = [];
      testFetchState.set(
        asFetchMock(
          mock(
            async () =>
              new Response(null, {
                status: 302,
                headers: {
                  Location: "https://nalus.usoud.cz/limit-exceeded.html",
                },
              }),
          ),
        ),
      );
      const { fetchNalus } = gatedFetch();
      await withDocumentStageWindow({
        source: ADAPTER_KEYS.CZ_US,
        now: () => 0,
        observe: (event) => {
          observations.push(event);
        },
        fetchPage: async () => {
          const result = await fetchNalus(
            "https://nalus.usoud.cz/Search/GetText.aspx?sz=fixture",
            { fetchStage },
          );
          expect(Result.isError(result)).toBe(true);
          return Result.ok({
            decisions: [],
            publisherRequest: PUBLISHER_REQUEST.ANSWERED,
            nextCursor: null,
          });
        },
      });
      if (fetchStage === "document") {
        expect(observations.at(0)).toEqual({
          event: DOCUMENT_FETCH_EVENT.fetchOutcome,
          source: ADAPTER_KEYS.CZ_US,
          outcome: "rate_limited",
          http_status: 302,
        });
        expect(observations.at(-1)).toMatchObject({
          aggregation: "page",
          attempted: 1,
          failed: 1,
        });
      } else {
        expect(observations).toEqual([
          {
            event: DOCUMENT_FETCH_EVENT.window,
            aggregation: "page",
            source: ADAPTER_KEYS.CZ_US,
            backlog: 0,
            attempted: 0,
            filled: 0,
            failed: 0,
            window_seconds: 0,
          },
        ]);
      }
    }
  });

  test("spends fewer requests a day than the court states it allows", () => {
    const requestsPerDay = DAY_IN_MS / NALUS_REQUEST_INTERVAL_MS;

    expect(requestsPerDay).toBeLessThan(NALUS_DAILY_REQUEST_LIMIT);
  });

  test("reserves a slot before every request, against the shared key", async () => {
    testFetchState.set(asFetchMock(mock(async () => new Response())));
    const { fetchNalus, trace } = gatedFetch();

    await fetchNalus("https://nalus.usoud.cz/Search/Search.aspx", {
      fetchStage: "listing",
    });
    await fetchNalus("https://nalus.usoud.cz/Search/GetText.aspx?sz=1-1-93_1", {
      fetchStage: "document",
    });
    await fetchNalus(
      "https://nalus.usoud.cz/Search/GetAbstract.aspx?sz=1-1-93_1",
      { fetchStage: "document" },
    );

    expect(trace.reservations).toHaveLength(3);
    for (const args of trace.reservations) {
      const { key, cooldownKey, dispatchKey } =
        publisherGateKeys("nalus-usoud");
      expect(args.slice(1)).toEqual([
        "3",
        key,
        cooldownKey,
        dispatchKey,
        String(NALUS_REQUEST_INTERVAL_MS),
      ]);
    }
  });

  test("waits out the reservation before the request leaves", async () => {
    const order: string[] = [];
    testFetchState.set(
      asFetchMock(
        mock(async () => {
          order.push("fetch");
          return new Response();
        }),
      ),
    );
    const fetchNalus = createNalusFetch({
      redis: () => ({
        send: () =>
          order.length === 0
            ? [NALUS_REQUEST_INTERVAL_MS, NALUS_REQUEST_INTERVAL_MS]
            : 0,
      }),
      sleep: async (durationMs) => {
        order.push(`sleep:${durationMs}`);
      },
    });

    await fetchNalus("https://nalus.usoud.cz/Search/Search.aspx", {
      fetchStage: "listing",
    });

    expect(order).toEqual(["sleep:18000", "fetch"]);
  });

  test("turns the court's limit redirect into a typed refusal", async () => {
    testFetchState.set(
      asFetchMock(
        mock(
          async () =>
            new Response(null, {
              status: 302,
              headers: {
                Location: "https://nalus.usoud.cz/limit-exceeded.html",
              },
            }),
        ),
      ),
    );
    const { fetchNalus } = gatedFetch();

    const refusal = await fetchNalus(
      "https://nalus.usoud.cz/Search/Search.aspx",
      { fetchStage: "listing" },
    );

    expect(Result.isError(refusal)).toBe(true);
    const error = Result.isError(refusal) ? refusal.error : undefined;
    expect(error).toBeInstanceOf(NalusRateLimitedError);
    expect(error).toMatchObject({
      httpStatus: 302,
      message: expect.stringContaining(String(NALUS_DAILY_REQUEST_LIMIT)),
    });
  });

  test("turns a plain 429 into the same refusal", async () => {
    testFetchState.set(
      asFetchMock(mock(async () => new Response("", { status: 429 }))),
    );
    const { fetchNalus } = gatedFetch();

    const refusal = await fetchNalus(
      "https://nalus.usoud.cz/Search/GetText.aspx?sz=1-1-93_1",
      { fetchStage: "document" },
    );

    expect(Result.isError(refusal)).toBe(true);
    const error = Result.isError(refusal) ? refusal.error : undefined;
    expect(error).toBeInstanceOf(NalusRateLimitedError);
    expect(error).toMatchObject({ httpStatus: 429 });
  });

  test("hands back the search form's own 302 unchanged", async () => {
    testFetchState.set(
      asFetchMock(
        mock(
          async () =>
            new Response(null, {
              status: 302,
              headers: { Location: "/Search/Results.aspx" },
            }),
        ),
      ),
    );
    const { fetchNalus } = gatedFetch();

    const response = await fetchNalus(
      "https://nalus.usoud.cz/Search/Search.aspx",
      {
        fetchStage: "listing",
        method: "POST",
        body: "ctl00%24MainContent%24but_search=Vyhledat",
      },
    );

    expect(Result.isOk(response) && response.value.status).toBe(302);
  });

  test("refuses a URL outside the publisher, without spending a slot", async () => {
    testFetchState.set(
      asFetchMock(
        mock(() => {
          throw new Error("a request outside NALUS must never be sent");
        }),
      ),
    );
    const { fetchNalus, trace } = gatedFetch();

    const foreign =
      "https://nalus.usoud.cz.attacker.example/Search/Search.aspx";
    const rejection = await rejectionOf(
      fetchNalus(foreign, { fetchStage: "listing" }),
    );

    expect(rejection).toMatchObject({
      message: `NALUS request escaped the publisher origin or path: ${foreign}`,
    });
    expect(trace.reservations).toEqual([]);
  });
});
