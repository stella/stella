import { describe, expect, mock, test } from "bun:test";

import { createPublisherGateSlot } from "@stll/case-law-adapters/publisher-policy";
import { fetchPublisher } from "@stll/case-law-adapters/retry";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import { getPublisherRequestGate } from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import { rejectionOf } from "@stll/property-testing/rejection";

import {
  registerSharedPublisherGate,
  withPublisherGateFixture,
} from "@/api/lib/rate-limit/publisher-request-gate";
import {
  acquireFormexBatch,
  runEuEcjRefetch,
} from "@/api/scripts/eu-ecj-refetch";
import { publisherGateRedisFixture } from "@/api/tests/helpers/publisher-gate-redis-fixture";
import { createTestFetch } from "@/api/tests/helpers/test-fetch";
import { asFetchMock } from "@/api/tests/helpers/test-tool-set";
import { rootPoolConnectionCount } from "@/api/tests/test-database-environment";
import { HAPPY_PATH_TIMEOUT_MS } from "@/api/tests/test-timeouts";

const testFetch = createTestFetch();

const refetch = async (
  argv: readonly string[],
  options: Omit<Parameters<typeof runEuEcjRefetch>[1], "publisherGate"> = {},
) =>
  await runEuEcjRefetch(argv, {
    publisherGate: getPublisherRequestGate(),
    ...options,
  });

describe("EU refresh command boundaries", () => {
  test("rejects a misplaced maintenance flag before legacy census or refetch", async () => {
    const before = rootPoolConnectionCount();
    for (const argv of [
      ["--census", "report.json", "--apply", "--maintenance"],
      ["--celex", "62021CJ0128", "--apply", "--maintenance"],
    ]) {
      expect(await refetch(argv)).toBe(2);
    }
    expect(rootPoolConnectionCount()).toBe(before);
    expect(await refetch(["--maintenance", "--help"])).toBe(0);
  });

  test("releases the maintenance lane when source lease acquisition rejects", async () => {
    const acquisitionError = new Error("lease database unavailable");
    let releases = 0;
    const acquisition = acquireFormexBatch({
      enterLane: async () => ({
        ingestionDb: "ingestion-db",
        release: async () => {
          releases++;
        },
      }),
      acquireSourceLease: async () => {
        throw acquisitionError;
      },
    });

    expect(await rejectionOf(acquisition)).toBe(acquisitionError);
    expect(releases).toBe(1);
  });

  test("releases the maintenance lane once for a held source lease", async () => {
    let releases = 0;
    const batch = await acquireFormexBatch({
      enterLane: async () => ({
        ingestionDb: "ingestion-db",
        release: async () => {
          releases++;
        },
      }),
      acquireSourceLease: async () => null,
    });

    expect(batch).toBeNull();
    expect(releases).toBe(1);
  });

  // The image runner forwards this exit code unchanged; that forwarding is
  // covered in apps/legal-atlas-runner's own tests.
  test("returns exit 1 for a resumable publisher refusal", async () => {
    const argv = [
      "--formex-only",
      "--ids-file",
      "ids.txt",
      "--results-out",
      "results.jsonl",
      "--apply",
    ];
    const calls: unknown[] = [];
    for (const resumeAfter of [null, "last-completed-row"]) {
      const exitCode = await refetch(argv, {
        formexRefresh: async (options) => {
          calls.push(options);
          return {
            type: "rate-limited",
            blockedId: "blocked-row",
            resumeAfter,
            cooldownUntilEpochMs: 123_456,
            results: [],
          };
        },
      });
      expect(exitCode).toBe(1);
    }
    expect(calls).toEqual([
      {
        publisherGate: getPublisherRequestGate(),
        idsFile: "ids.txt",
        resultsOut: "results.jsonl",
        apply: true,
        limit: null,
        after: null,
      },
      {
        publisherGate: getPublisherRequestGate(),
        idsFile: "ids.txt",
        resultsOut: "results.jsonl",
        apply: true,
        limit: null,
        after: null,
      },
    ]);
    expect(rootPoolConnectionCount()).toBe(0);
  });

  test.each([
    { rate: "2", times: [5000, 6000, 7000] },
    { rate: "0.5", times: [5000, 7000, 9000] },
  ])(
    "$rate requests per second waits out the shared cooldown and interval",
    async ({ rate, times }) => {
      let now = 0;
      const store = publisherGateRedisFixture(() => now);
      const sentAt: number[] = [];
      testFetch.set(
        asFetchMock(
          mock(async () => {
            sentAt.push(now);
            return new Response("", { status: 200 });
          }),
        ),
      );
      const send = async () =>
        await fetchPublisher("https://publications.europa.eu/formex", {
          adapterKey: ADAPTER_KEYS.EU_ECJ,
          fetchStage: "document",
          timeoutMs: HAPPY_PATH_TIMEOUT_MS,
        });

      registerSharedPublisherGate();
      const exitCode = await withPublisherGateFixture(
        {
          redis: () => store.redis,
          sleep: async (durationMs) => {
            now += durationMs;
          },
        },
        async () => {
          // What the scheduled crawl leaves in the shared store.
          await createPublisherGateSlot("cellar-eu").defer(5000);
          return await refetch(
            [
              "--formex-only",
              "--ids-file",
              "ids.txt",
              "--requests-per-second",
              rate,
            ],
            {
              formexRefresh: async () => {
                await send();
                await send();
                await send();
                return { type: "complete", results: [] };
              },
            },
          );
        },
      );

      expect(exitCode).toBe(0);
      expect(sentAt).toEqual([...times]);
    },
  );

  test("the missing-languages mode runs the backfill with its own flags", async () => {
    const calls: (readonly string[])[] = [];
    const exitCode = await refetch(
      ["--missing-languages", "--newest", "2026-10", "--oldest", "2023-01"],
      {
        missingLanguages: async (argv) => {
          calls.push(argv);
          return 0;
        },
        formexRefresh: async () => {
          throw new Error("a backfill run must not reach the Formex refresh");
        },
      },
    );
    expect(exitCode).toBe(0);
    expect(calls).toEqual([["--newest", "2026-10", "--oldest", "2023-01"]]);
    expect(rootPoolConnectionCount()).toBe(0);
  });

  test("the missing-languages mode refuses an applied run without a journal", async () => {
    expect(await refetch(["--missing-languages", "--apply"])).toBe(1);
    expect(await refetch(["--missing-languages", "--newest", "2026-13"])).toBe(
      1,
    );
    expect(rootPoolConnectionCount()).toBe(0);
  });

  test("returns exit 0 after a completed Formex refresh", async () => {
    const exitCode = await refetch(["--formex-only", "--ids-file", "ids.txt"], {
      formexRefresh: async () => ({ type: "complete", results: [] }),
    });
    expect(exitCode).toBe(0);
    expect(rootPoolConnectionCount()).toBe(0);
  });

  test("rejects Formex-only flags in a full refetch", async () => {
    for (const flag of ["--ids-file", "--results-out"]) {
      expect(await refetch(["--celex", "62022CJ0123", flag, "file.txt"])).toBe(
        1,
      );
    }
    expect(rootPoolConnectionCount()).toBe(0);
  });
  test("rejects invalid pacing before opening a database session", async () => {
    for (const rate of ["0", "-1", "2.1", "Infinity", "invalid"]) {
      expect(await refetch(["--requests-per-second", rate])).toBe(1);
    }
    expect(rootPoolConnectionCount()).toBe(0);
  });

  test("requires a journal for applied Formex refreshes", async () => {
    expect(
      await refetch(["--formex-only", "--apply", "--ids-file", "ids.txt"]),
    ).toBe(1);
    expect(rootPoolConnectionCount()).toBe(0);
  });

  test("rejects missing and competing Formex inputs before database access", async () => {
    expect(await refetch(["--formex-only"])).toBe(1);
    expect(
      await refetch([
        "--formex-only",
        "--ids-file",
        "ids.txt",
        "--celex",
        "62022CJ0123",
      ]),
    ).toBe(1);
    expect(rootPoolConnectionCount()).toBe(0);
  });
});
