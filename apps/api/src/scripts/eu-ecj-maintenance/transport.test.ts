import "@/api/handlers/case-law/ingestion/adapters/publisher-request-gate";
import { Result } from "better-result";
import { afterEach, describe, expect, mock, test } from "bun:test";

import {
  deferPublisherGate,
  withPublisherRequestRateLimit,
} from "@stll/case-law-adapters/publisher-policy";
import { fetchPublisher } from "@stll/case-law-adapters/retry";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";

import { listEcjWindowVariants } from "@/api/handlers/case-law/ingestion/adapters/eu-ecj";
import {
  CONSECUTIVE_PUBLISHER_FAILURE_LIMIT,
  createMaintenanceBudget,
  publisherStartHold,
} from "@/api/scripts/eu-ecj-maintenance/budget";
import { createTestFetch } from "@/api/tests/helpers/test-fetch";
import { asFetchMock } from "@/api/tests/helpers/test-tool-set";
import { HAPPY_PATH_TIMEOUT_MS } from "@/api/tests/test-timeouts";

import responses from "./__fixtures__/cellar-http.json";

const publisher = createTestFetch();
afterEach(() => publisher.restore());

const listingUrl = "https://publications.europa.eu/webapi/rdf/sparql";
const manifestation = responses.redirect.sourceUrl;
const itemUrl = `${manifestation}/DOC_1`;
const listingBody = await Bun.file(
  new URL("__fixtures__/cellar-listing.json", import.meta.url),
).text();
const itemBody = new TextDecoder().decode(
  Bun.gunzipSync(
    await Bun.file(
      new URL("__fixtures__/cellar-item.html.gz", import.meta.url),
    ).bytes(),
  ),
);

const fixture = ({ failCooldownWrite = false } = {}) => {
  let clock = Date.parse("2026-12-02T11:05:00Z");
  let next = clock;
  let cooldown = clock;
  const signal = new AbortController().signal;
  const budget = createMaintenanceBudget(signal, 20, () => clock);
  const run = async <T>(operation: () => Promise<T>) =>
    await withPublisherRequestRateLimit({
      gateId: "cellar-eu",
      requestsPerSecond: 1,
      controls: budget.controls,
      dependencies: {
        redis: () => ({
          send: (_command: string, args: string[]) => {
            if (args.at(2)?.endsWith(":cooldown")) {
              const duration = args.at(3);
              if (duration !== undefined) {
                if (failCooldownWrite) {
                  throw new Error("Cooldown store unavailable");
                }
                cooldown = Math.max(cooldown, clock + Number(duration));
                return cooldown;
              }
              if (args[0]?.includes("untilAt > now and untilAt")) {
                return cooldown > clock ? cooldown : 0;
              }
              return Math.max(0, cooldown - clock);
            }
            const wait = Math.max(clock, next, cooldown) - clock;
            next = clock + wait + Number(args.at(-1));
            return wait;
          },
        }),
        sleep: async (ms: number) => {
          clock += ms;
        },
      },
      operation,
    });
  const fetchDocument = async () =>
    await fetchPublisher(manifestation, {
      adapterKey: ADAPTER_KEYS.EU_ECJ,
      fetchStage: "document",
      retryPolicy: "publisher-backoff",
      timeoutMs: HAPPY_PATH_TIMEOUT_MS,
      signal,
    });
  return { run, fetchDocument, budget, signal, now: () => clock };
};

describe("EU maintenance recorded publisher transport", () => {
  test("reads both recorded listings and charges the redirected item request", async () => {
    const { run, fetchDocument, budget, signal, now } = fixture();
    const sends: { url: string; clock: number }[] = [];
    publisher.set(
      asFetchMock(
        mock(async (url: string | URL | Request) => {
          const address = url instanceof Request ? url.url : url.toString();
          sends.push({ url: address, clock: now() });
          if (address === listingUrl) {
            return new Response(listingBody, {
              headers: { "Content-Type": "application/sparql-results+json" },
            });
          }
          if (address === manifestation) {
            return new Response(null, responses.redirect);
          }
          expect(address).toBe(itemUrl);
          return new Response(itemBody, {
            headers: { "Content-Type": "application/xhtml+xml" },
          });
        }),
      ),
    );
    await run(async () => {
      const window = { dateFrom: "2024-01-18", dateTo: "2024-01-18", signal };
      const first = await listEcjWindowVariants(window);
      expect(first).toHaveLength(2);
      expect(await listEcjWindowVariants(window)).toEqual(first);
      expect(await (await fetchDocument()).text()).toBe(itemBody);
    });
    expect(sends.map(({ url }) => url)).toEqual([
      listingUrl,
      listingUrl,
      manifestation,
      itemUrl,
    ]);
    expect(
      sends.map(({ clock }) => clock - (sends[0]?.clock ?? clock)),
    ).toEqual([0, 1000, 2000, 3000]);
    expect(budget.requests()).toBe(4);
  });

  for (const [response, outcome] of [
    [responses.refusal, "publisher-refusal"],
    [responses.transient, "publisher-transient"],
  ] as const) {
    test(`retains status and Retry-After for ${response.status} and stops before another send`, async () => {
      const { run, fetchDocument, budget, now } = fixture();
      const fetch = mock(async () => new Response(null, response));
      publisher.set(asFetchMock(fetch));
      const started = now();
      await run(async () => {
        expect((await Result.tryPromise(fetchDocument)).isErr()).toBe(true);
        expect(await publisherStartHold(false, now)).toEqual({
          type: "cooldown-held",
          retryAt: started + Number(response.headers["Retry-After"]) * 1000,
        });
        expect((await Result.tryPromise(fetchDocument)).isErr()).toBe(true);
      });
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(budget.stopped()).toMatchObject({
        type: outcome,
        status: response.status,
        retryAfter: response.headers["Retry-After"],
      });
      const stop = budget.stopped();
      expect(stop?.type).toBe(outcome);
      if (
        stop?.type === "publisher-refusal" ||
        stop?.type === "publisher-transient"
      ) {
        expect(stop.retryAt - started).toBeGreaterThanOrEqual(
          Number(response.headers["Retry-After"]) * 1000,
        );
      }
    });
  }

  test("stops with typed response evidence when shared cooldown persistence fails", async () => {
    const { run, fetchDocument, budget } = fixture({ failCooldownWrite: true });
    const fetch = mock(async () => new Response(null, responses.transient));
    publisher.set(asFetchMock(fetch));
    await run(async () => {
      const result = await Result.tryPromise(fetchDocument);
      expect(result.isErr()).toBe(true);
      expect(budget.stopped()).toMatchObject({
        type: "publisher-cooldown-failed",
        status: responses.transient.status,
        retryAfter: responses.transient.headers["Retry-After"],
      });
      expect((await Result.tryPromise(fetchDocument)).isErr()).toBe(true);
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  test("holds startup until the shared retry time unless explicitly overridden", async () => {
    const { run, now, signal } = fixture();
    await run(async () => {
      const retryAt = await deferPublisherGate("cellar-eu", 120_000, signal);
      if (retryAt === null) {
        expect.unreachable();
      }
      expect(await publisherStartHold(false, now)).toEqual({
        type: "cooldown-held",
        retryAt,
      });
      expect(await publisherStartHold(true, now)).toBeNull();
      expect(await publisherStartHold(false, () => retryAt)).toBeNull();
    });
  });

  test("stops a consecutive server-error streak before spending the request cap", async () => {
    const { run, fetchDocument, budget } = fixture();
    const fetch = mock(async () => new Response(null, responses.serverError));
    publisher.set(asFetchMock(fetch));
    await run(async () => {
      // The first failures are typed by the adapter. The breaker prevents the
      // request after the configured streak from reaching the transport.
      for (
        let attempt = 0;
        attempt <= CONSECUTIVE_PUBLISHER_FAILURE_LIMIT;
        attempt++
      ) {
        expect((await Result.tryPromise(fetchDocument)).isErr()).toBe(true);
      }
    });
    expect(fetch).toHaveBeenCalledTimes(CONSECUTIVE_PUBLISHER_FAILURE_LIMIT);
    expect(budget.requests()).toBe(CONSECUTIVE_PUBLISHER_FAILURE_LIMIT);
    expect(budget.stopped()).toMatchObject({
      type: "publisher-transient",
      status: 503,
      retryAfter: null,
    });
  });
});
