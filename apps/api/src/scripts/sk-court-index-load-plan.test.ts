import { panic, Result } from "better-result";
import { expect, test } from "bun:test";

import {
  ADAPTER_KEYS,
  IMPORT_SOURCE_KEYS,
} from "@stll/case-law-ingestion-core/ingestion-constants";
import type { IngestionResult } from "@stll/case-law-ingestion-core/ingestion-types";
import {
  combine,
  defaultConfig,
  type VerdictKind,
} from "@stll/db-load-gate/health";
import { busyWindow } from "@stll/db-load-gate/indicators";

import {
  SK_COURT_INDEX_VERSION,
  SkCollectionIssueError,
  type SkCourtIndexHeldDecision,
  type SkCourtIndexReadEntry,
} from "@/api/lib/legal-search/sk-collection-enrichment";
import {
  extendSkCourtIndexLoadLedger,
  loadSkCourtIndex,
  openSkCourtIndexLoad,
  planSkCourtIndexLoad,
  readSkCourtIndexLoadLedger,
  settleSkCourtIndexLoad,
  skCourtIndexLoadGovernor,
  type SkCourtIndexLoadPorts,
  summarizeSkCourtIndexTexts,
  textsToAskFor,
} from "@/api/scripts/sk-court-index-load-plan";
import {
  skNssIndexEntry,
  skNssIndexPdf,
} from "@/api/tests/helpers/sk-nss-index-fixture";

const runOf = (entries: readonly SkCourtIndexReadEntry[]) => ({
  status: "complete" as const,
  version: SK_COURT_INDEX_VERSION,
  total: entries.length,
  entries: [...entries],
  unknownFields: [],
  completedOn: "2026-01-02",
});

const heldAs = (
  { record: { ecli, docket, fileNumber, decisionDate } }: SkCourtIndexReadEntry,
  overrides: Partial<SkCourtIndexHeldDecision> = {},
): SkCourtIndexHeldDecision => ({
  id: `held-${ecli}`,
  adapterKey: ADAPTER_KEYS.SK_COURTS,
  ecli,
  docket,
  fileNumber,
  decisionDate,
  corpusMirrorStatus: "settled",
  ...overrides,
});

const eclis = (entries: readonly SkCourtIndexReadEntry[]) =>
  entries.map(({ record }) => record.ecli);

test("a text is loaded only for a decision no source holds", () => {
  const [portal, own, sibling, conflicting, elsewhere, missing] = [
    1, 2, 3, 4, 5, 6,
  ].map((index) => skNssIndexEntry(index));
  if (
    portal === undefined ||
    own === undefined ||
    sibling === undefined ||
    conflicting === undefined ||
    elsewhere === undefined ||
    missing === undefined
  ) {
    panic("The fixture must name six records");
  }
  const silent = skNssIndexEntry(7, {
    hesla_pre_evidenciu: [],
    has_pravna_veta: false,
    pravna_veta: null,
    ZR_pravna_veta: null,
  });
  const plan = planSkCourtIndexLoad(
    runOf([portal, own, sibling, conflicting, elsewhere, missing, silent]),
    [
      heldAs(portal),
      heldAs(own, { adapterKey: IMPORT_SOURCE_KEYS.SK_NSS_INDEX }),
      heldAs(sibling, { ecli: `${sibling.record.ecli.slice(0, -1)}2` }),
      heldAs(conflicting, { decisionDate: "2024-03-01" }),
      heldAs(elsewhere, { adapterKey: ADAPTER_KEYS.SK_US }),
    ],
  );
  expect(eclis(plan.texts)).toEqual(eclis([missing, silent]));
  expect(plan.alreadyLoaded).toBe(1);
  expect(plan.heldByPortal).toBe(1);
  expect(plan.reported.map(({ status }) => status)).toEqual([
    "ecli-differs",
    "conflicting",
    "held-by-other-source",
  ]);
  // Sentences belong to every listed decision, whoever holds its text.
  expect(eclis(plan.sentences)).not.toContain(silent.record.ecli);
  expect(plan.sentences).toHaveLength(6);
});

type FakePorts = Pick<
  SkCourtIndexLoadPorts,
  "portalHoldsEcli" | "readDecisionPdf"
> & {
  writeText: (
    decision: IngestionResult,
  ) => Promise<{ status: "written" } | { status: "failed"; reason: string }>;
  /** Runs before each record; rejects once the lease is lost. */
  renew: (source: "text" | "sentence") => Promise<void>;
  /** The source another run holds. */
  busy: "text" | "sentence" | null;
  /** The database's verdict each time the governor asks. */
  verdict: () => VerdictKind;
  /** Reads the verdict in place of `verdict`, under the load's settings. */
  verdictReader: Parameters<
    typeof skCourtIndexLoadGovernor
  >[0]["verdictReader"];
  /** Runs in each wait the governor places. */
  onSleep: () => void;
  signal: AbortSignal;
  /** The governor's clock. */
  clock: { now: number };
};

const ports = (
  overrides: Partial<FakePorts> = {},
): SkCourtIndexLoadPorts & { written: IngestionResult[]; log: string[] } => {
  const written: IngestionResult[] = [];
  const log: string[] = [];
  const write = async (input: IngestionResult) => {
    written.push(input);
    return await Promise.resolve({ status: "written" as const });
  };
  const fakes: FakePorts = {
    readDecisionPdf: async () =>
      await Promise.resolve(
        Result.ok({ status: "read" as const, bytes: skNssIndexPdf() }),
      ),
    portalHoldsEcli: async () => await Promise.resolve(false),
    writeText: write,
    renew: async () => {
      await Promise.resolve();
    },
    busy: null,
    verdict: () => "normal",
    verdictReader: () => async () =>
      await Promise.resolve({ kind: fakes.verdict(), signals: [] }),
    onSleep: () => undefined,
    signal: new AbortController().signal,
    clock: { now: 1_000_000 },
    ...overrides,
  };
  const under =
    (
      source: "text" | "sentence",
      writeRecord: FakePorts["writeText"],
    ): SkCourtIndexLoadPorts["underTextLease"] =>
    async (phase) => {
      if (fakes.busy === source) {
        return Result.ok(null);
      }
      log.push(`${source} lease taken`);
      const result = await phase({
        write: async (record) => {
          log.push(`${source} written`);
          return await writeRecord(record);
        },
        renew: async () => {
          log.push(`${source} lease renewed`);
          await fakes.renew(source);
        },
        signal: fakes.signal,
      });
      log.push(`${source} lease released`);
      return Result.ok(result);
    };
  return {
    written,
    log,
    readDecisionPdf: fakes.readDecisionPdf,
    portalHoldsEcli: fakes.portalHoldsEcli,
    underTextLease: under("text", fakes.writeText),
    underSentenceLease: under("sentence", write),
    governor: skCourtIndexLoadGovernor({
      config: defaultConfig,
      verdictReader: fakes.verdictReader,
      clock: () => fakes.clock.now,
      sleep: async (milliseconds) => {
        fakes.clock.now += milliseconds;
        fakes.onSleep();
        await Promise.resolve();
      },
    }),
    onHold: ({ verdict }) => {
      log.push(`held by ${verdict}`);
    },
  };
};

test("texts are written before the sentences that attach to them", async () => {
  const entry = skNssIndexEntry();
  const { record } = entry;
  const run = ports();
  const loaded = await loadSkCourtIndex(
    { texts: [entry], sentences: [entry] },
    1,
    run,
  );
  expect(loaded).toEqual({
    end: { status: "finished" },
    texts: [{ ecli: record.ecli, status: "written" }],
    sentences: [{ ecli: record.ecli, status: "written" }],
  });
  expect(run.written.map(({ fulltext }) => fulltext === undefined)).toEqual([
    false,
    true,
  ]);
});

test("a decision the portal published while its PDF was read is not written", async () => {
  const entry = skNssIndexEntry();
  const { record } = entry;
  const answers = [false, true];
  const run = ports({
    portalHoldsEcli: async () =>
      await Promise.resolve(answers.shift() ?? panic("Asked too often")),
  });
  expect(
    (await loadSkCourtIndex({ texts: [entry], sentences: [] }, 1, run)).texts,
  ).toEqual([{ ecli: record.ecli, status: "held-by-portal" }]);
  expect(run.written).toEqual([]);
});

test("a PDF without text is reported and nothing is written", async () => {
  const entry = skNssIndexEntry();
  const { record } = entry;
  const run = ports({
    readDecisionPdf: async () =>
      await Promise.resolve(
        Result.ok({ status: "read" as const, bytes: skNssIndexPdf([[]]) }),
      ),
  });
  expect(
    (await loadSkCourtIndex({ texts: [entry], sentences: [] }, 1, run)).texts,
  ).toEqual([
    {
      ecli: record.ecli,
      status: "incomplete",
      reason: "no-text",
      detail: "The PDF holds no readable text",
    },
  ]);
  expect(run.written).toEqual([]);
});

test("a load stops after repeated failures and leaves the sentences for later", async () => {
  const texts = Array.from({ length: 20 }, (_, index) =>
    skNssIndexEntry(index + 1),
  );
  const run = ports({
    writeText: async () =>
      await Promise.resolve({ status: "failed" as const, reason: "busy" }),
  });
  const loaded = await loadSkCourtIndex({ texts, sentences: texts }, 20, run);
  expect(loaded.end.status).toBe("stopped");
  expect(loaded.texts).toHaveLength(5);
  expect(loaded.sentences).toEqual([]);
});

test.each(["robots-denied", "disabled"] as const)(
  "a load that is %s stops before the next request and settles nothing",
  async (status) => {
    const texts = [1, 2, 3].map((index) => skNssIndexEntry(index));
    let requests = 0;
    const loaded = await loadSkCourtIndex(
      { texts, sentences: texts },
      3,
      ports({
        readDecisionPdf: async () => {
          requests += 1;
          return await Promise.resolve(Result.ok({ status }));
        },
      }),
    );
    expect(requests).toBe(1);
    expect(loaded).toEqual({
      end: { status: "refused", reason: status },
      texts: [],
      sentences: [],
    });
    const run = runOf(texts);
    const summary = summarizeSkCourtIndexTexts(
      planSkCourtIndexLoad(run, []),
      extendSkCourtIndexLoadLedger(
        readSkCourtIndexLoadLedger(run, null),
        loaded,
      ),
      loaded.texts,
    );
    expect(summary.settled).toBe(false);
    expect(summary.counts).toMatchObject({ "not-asked": 3 });
  },
);

test("limited runs over one walk settle every text, and ask again only for failures", async () => {
  const records = [1, 2, 3, 4, 5].map((index) => skNssIndexEntry(index));
  const [noDocument, notListed, failing, empty, good] = records.map(
    ({ record }) => record.ecli,
  );
  const run = runOf(records);
  const plan = planSkCourtIndexLoad(run, []);
  const asked: string[] = [];
  let saved: unknown = null;
  const runOnce = async (failingReads: boolean) => {
    const ledger = readSkCourtIndexLoadLedger(run, saved);
    const loaded = await loadSkCourtIndex(
      { texts: textsToAskFor(plan.texts, ledger), sentences: [] },
      2,
      ports({
        readDecisionPdf: async (ecli) => {
          asked.push(ecli);
          if (ecli === failing && failingReads) {
            return await Promise.resolve(
              Result.err(
                new SkCollectionIssueError({
                  message: "busy",
                  issueUrl: "https://court.example",
                }),
              ),
            );
          }
          if (ecli === noDocument || ecli === notListed) {
            return await Promise.resolve(
              Result.ok({
                status: ecli === noDocument ? "no-document" : "not-listed",
              }),
            );
          }
          return await Promise.resolve(
            Result.ok({
              status: "read",
              bytes: ecli === empty ? skNssIndexPdf([[]]) : skNssIndexPdf(),
            }),
          );
        },
      }),
    );
    const extended = extendSkCourtIndexLoadLedger(ledger, loaded);
    saved = structuredClone(extended);
    return summarizeSkCourtIndexTexts(plan, extended, loaded.texts);
  };

  expect((await runOnce(true)).settled).toBe(false);
  expect((await runOnce(true)).settled).toBe(false);
  // The failure waited behind the record nobody had asked for yet.
  expect(asked).toEqual([noDocument, notListed, failing, empty].map(String));
  asked.length = 0;
  const last = await runOnce(false);
  expect(asked).toEqual([good, failing].map(String));
  expect(last).toEqual({
    settled: true,
    counts: {
      loaded: 2,
      "held-by-portal": 0,
      "no-document": 1,
      "not-listed": 1,
      "incomplete:no-text": 1,
    },
  });

  // Another walk starts from nothing, and a damaged file is never read as one.
  expect(
    readSkCourtIndexLoadLedger({ ...run, completedOn: "2026-02-03" }, saved)
      .texts,
  ).toEqual([]);
  expect(() => readSkCourtIndexLoadLedger(run, { texts: [] })).toThrow(
    "is not a saved load",
  );
});

test("a damaged PDF fails its own record, and a lost lease keeps what was collected", async () => {
  const texts = [1, 2, 3].map((index) => skNssIndexEntry(index));
  const [damaged, good] = eclis(texts);
  const lost = new Error("lease lost");
  let writes = 0;
  const loaded = await loadSkCourtIndex(
    { texts, sentences: texts },
    3,
    ports({
      readDecisionPdf: async (ecli) =>
        await Promise.resolve(
          Result.ok({
            status: "read" as const,
            bytes:
              ecli === damaged ? skNssIndexPdf().slice(0, 40) : skNssIndexPdf(),
          }),
        ),
      writeText: async () => {
        writes += 1;
        return writes === 1
          ? await Promise.resolve({ status: "written" as const })
          : await Promise.reject(lost);
      },
    }),
  );
  expect(loaded).toEqual({
    end: { status: "interrupted", cause: lost },
    texts: [
      { ecli: String(damaged), status: "failed", reason: expect.any(String) },
      { ecli: String(good), status: "written" },
    ],
    sentences: [],
  });
});

test("a decision an earlier run stored settles nothing once it is gone", () => {
  const [stored, portal] = [skNssIndexEntry(1), skNssIndexEntry(2)];
  const run = runOf([stored, portal]);
  const ledger = {
    ...readSkCourtIndexLoadLedger(run, null),
    texts: [
      { ecli: stored.record.ecli, status: "written" as const },
      { ecli: portal.record.ecli, status: "held-by-portal" as const },
    ],
  };
  const settledWith = (held: readonly SkCourtIndexHeldDecision[]) =>
    summarizeSkCourtIndexTexts(planSkCourtIndexLoad(run, held), ledger, [])
      .settled;
  expect(settledWith([])).toBe(false);
  expect(
    settledWith([
      heldAs(stored, { adapterKey: IMPORT_SOURCE_KEYS.SK_NSS_INDEX }),
      heldAs(portal),
    ]),
  ).toBe(true);
});

test("each source's lease is taken when its phase starts and renewed for every record", async () => {
  const texts = [skNssIndexEntry(1), skNssIndexEntry(2)];
  const run = ports({
    readDecisionPdf: async () =>
      await Promise.resolve(Result.ok({ status: "no-document" as const })),
  });
  await loadSkCourtIndex({ texts, sentences: texts.slice(0, 1) }, 2, run);
  expect(run.log).toEqual([
    "text lease taken",
    "text lease renewed",
    "text lease renewed",
    "text lease released",
    "sentence lease taken",
    "sentence lease renewed",
    "sentence written",
    "sentence lease released",
  ]);
});

test("a sentence source another run holds leaves the texts of this run", async () => {
  const entry = skNssIndexEntry();
  const loaded = await loadSkCourtIndex(
    { texts: [entry], sentences: [entry] },
    1,
    ports({ busy: "sentence" }),
  );
  expect(loaded).toEqual({
    end: { status: "busy" },
    texts: [{ ecli: entry.record.ecli, status: "written" }],
    sentences: [],
  });
});

test("a publisher's refusal ends the load before its next request, and its record waits behind the others", async () => {
  const texts = [1, 2, 3].map((index) => skNssIndexEntry(index));
  const [refused, ...others] = eclis(texts);
  const run = runOf(texts);
  let requests = 0;
  const loaded = await loadSkCourtIndex(
    { texts, sentences: texts },
    3,
    ports({
      readDecisionPdf: async () => {
        requests += 1;
        return await Promise.resolve(
          Result.ok({ status: "publisher-refused" as const, httpStatus: 429 }),
        );
      },
    }),
  );
  expect(requests).toBe(1);
  expect(loaded).toEqual({
    end: {
      status: "refused",
      reason: "publisher-refused",
      httpStatus: 429,
      ecli: String(refused),
    },
    texts: [
      { ecli: String(refused), status: "failed", reason: "publisher-refused" },
    ],
    sentences: [],
  });
  const ledger = extendSkCourtIndexLoadLedger(
    readSkCourtIndexLoadLedger(run, null),
    loaded,
  );
  expect(eclis(textsToAskFor(texts, ledger))).toEqual([
    ...others,
    String(refused),
  ]);
});

test("a text whose corpus write is unfinished is reported apart and written again", async () => {
  const entry = skNssIndexEntry();
  const run = runOf([entry]);
  const own = { adapterKey: IMPORT_SOURCE_KEYS.SK_NSS_INDEX };
  const plan = planSkCourtIndexLoad(run, [
    heldAs(entry, { ...own, corpusMirrorStatus: "pending" }),
  ]);
  expect(eclis(plan.unsettled)).toEqual([entry.record.ecli]);
  expect(plan).toMatchObject({ texts: [], alreadyLoaded: 0 });
  const ledger = readSkCourtIndexLoadLedger(run, null);
  expect(summarizeSkCourtIndexTexts(plan, ledger, [])).toEqual({
    settled: false,
    counts: { loaded: 0, "held-by-portal": 0, "corpus-write-pending": 1 },
  });
  const load = ports();
  const loaded = await loadSkCourtIndex(
    { texts: textsToAskFor(plan.unsettled, ledger), sentences: [] },
    1,
    load,
  );
  expect(load.written).toHaveLength(1);
  expect(summarizeSkCourtIndexTexts(plan, ledger, loaded.texts)).toEqual({
    settled: true,
    counts: { loaded: 1, "held-by-portal": 0 },
  });
  // The next plan holds it whole.
  expect(planSkCourtIndexLoad(run, [heldAs(entry, own)])).toMatchObject({
    unsettled: [],
    alreadyLoaded: 1,
  });
});

test("a busy database delays the request and the write, and no request goes out meanwhile", async () => {
  const [first, second] = [skNssIndexEntry(1), skNssIndexEntry(2)];
  // Held before the first request, and again before that text is written.
  const verdicts: VerdictKind[] = ["stop", "unknown", "normal", "stop"];
  const run = ports({
    verdict: () => verdicts.shift() ?? "normal",
    readDecisionPdf: async () => {
      run.log.push("requested");
      return await Promise.resolve(
        Result.ok({ status: "read" as const, bytes: skNssIndexPdf() }),
      );
    },
  });
  const loaded = await loadSkCourtIndex(
    { texts: [first, second], sentences: [] },
    2,
    run,
  );
  expect(loaded.end).toEqual({ status: "finished" });
  expect(run.log).toEqual([
    "text lease taken",
    "held by stop",
    "held by unknown",
    "text lease renewed",
    "requested",
    "held by stop",
    "text written",
    "text lease renewed",
    "requested",
    "text written",
    "text lease released",
    "sentence lease taken",
    "sentence lease released",
  ]);
});

test("a run the governor stops keeps its ledger, and the next run goes on from it", async () => {
  const records = [1, 2, 3].map((index) => skNssIndexEntry(index));
  const [first, ...others] = records;
  const run = runOf(records);
  const plan = planSkCourtIndexLoad(run, []);
  const asked: string[] = [];
  let calm = true;
  const readDecisionPdf: SkCourtIndexLoadPorts["readDecisionPdf"] = async (
    ecli,
  ) => {
    asked.push(ecli);
    return await Promise.resolve(Result.ok({ status: "no-document" as const }));
  };
  const empty = readSkCourtIndexLoadLedger(run, null);
  const held = await loadSkCourtIndex(
    { texts: textsToAskFor(plan.texts, empty), sentences: records },
    3,
    ports({
      readDecisionPdf: async (ecli, signal) => {
        calm = false;
        return await readDecisionPdf(ecli, signal);
      },
      verdict: () => (calm ? "normal" : "stop"),
    }),
  );
  expect(held).toEqual({
    end: { status: "held", verdict: "stop" },
    texts: [{ ecli: String(first?.record.ecli), status: "no-document" }],
    sentences: [],
  });
  const ledger = readSkCourtIndexLoadLedger(
    run,
    structuredClone(extendSkCourtIndexLoadLedger(empty, held)),
  );
  const rest = await loadSkCourtIndex(
    { texts: textsToAskFor(plan.texts, ledger), sentences: [] },
    3,
    ports({ readDecisionPdf }),
  );
  expect(asked).toEqual([String(first?.record.ecli), ...eclis(others)]);
  expect(
    summarizeSkCourtIndexTexts(
      plan,
      extendSkCourtIndexLoadLedger(ledger, rest),
      rest.texts,
    ).settled,
  ).toBe(true);
});

test("a stopped task ends a hold at once and keeps what was collected", async () => {
  const records = [1, 2].map((index) => skNssIndexEntry(index));
  const stop = new AbortController();
  const reason = new DOMException("The task was stopped", "AbortError");
  let writes = 0;
  const loaded = await loadSkCourtIndex(
    { texts: records, sentences: records },
    2,
    ports({
      signal: stop.signal,
      verdict: () => (writes === 0 ? "normal" : "stop"),
      writeText: async () => {
        writes += 1;
        return await Promise.resolve({ status: "written" as const });
      },
      onSleep: () => {
        if (writes === 1) {
          stop.abort(reason);
        }
      },
    }),
  );
  expect(loaded).toEqual({
    end: { status: "interrupted", cause: reason },
    texts: [{ ecli: String(eclis(records).at(0)), status: "written" }],
    sentences: [],
  });
});

test("a hold past the longest saves the run, frees the lane, and the next run goes on", async () => {
  const records = [1, 2].map((index) => skNssIndexEntry(index));
  const run = runOf(records);
  const plan = planSkCourtIndexLoad(run, []);
  let laneHeld = false;
  let saved: unknown = null;
  const runOnce = async (verdict: VerdictKind) => {
    expect(laneHeld).toBe(false);
    laneHeld = true;
    // Inside the default busy window, which a longest hold would not count.
    const startedAt = Date.UTC(2026, 11, 23, 5, 45);
    const clock = { now: startedAt };
    const ledger = readSkCourtIndexLoadLedger(run, saved);
    const loaded = await loadSkCourtIndex(
      { texts: textsToAskFor(plan.texts, ledger), sentences: [] },
      2,
      ports({
        clock,
        verdict: () => verdict,
        readDecisionPdf: async () =>
          await Promise.resolve(Result.ok({ status: "no-document" })),
      }),
    );
    await settleSkCourtIndexLoad(loaded, {
      save: async (result) => {
        expect(laneHeld).toBe(true);
        saved = structuredClone(extendSkCourtIndexLoadLedger(ledger, result));
        await Promise.resolve();
      },
      releaseLane: async () => {
        laneHeld = false;
        await Promise.resolve();
      },
    });
    return { loaded, heldMinutes: (clock.now - startedAt) / 60_000 };
  };
  const held = await runOnce("stop");
  expect(held.loaded.end).toEqual({ status: "held", verdict: "stop" });
  expect(held.heldMinutes).toBeGreaterThanOrEqual(15);
  expect(held.heldMinutes).toBeLessThan(20);
  const next = await runOnce("normal");
  expect(next.loaded.end).toEqual({ status: "finished" });
  expect(next.loaded.texts).toHaveLength(2);
});

test("a busy window holds the load without a request or a write, and ends it", async () => {
  const [text, sentence] = [skNssIndexEntry(1), skNssIndexEntry(2)];
  // 06:45 in Prague: more than an hour of the default busy window is left.
  const startedAt = Date.UTC(2026, 11, 23, 5, 45);
  for (const plan of [
    { texts: [text], sentences: [sentence] },
    { texts: [], sentences: [sentence] },
  ]) {
    const clock = { now: startedAt };
    let requests = 0;
    const fakes = ports({
      clock,
      verdictReader: (config) => async () =>
        await Promise.resolve(
          combine([busyWindow({ now: () => clock.now, config })]),
        ),
      readDecisionPdf: async () => {
        requests += 1;
        return await Promise.resolve(
          Result.ok({ status: "read", bytes: skNssIndexPdf() }),
        );
      },
    });
    const loaded = await loadSkCourtIndex(plan, 1, fakes);
    expect(loaded.end.status).toBe("held");
    expect(requests).toBe(0);
    expect(fakes.written).toEqual([]);
    const heldMinutes = (clock.now - startedAt) / 60_000;
    expect(heldMinutes).toBeGreaterThanOrEqual(15);
    expect(heldMinutes).toBeLessThan(20);
  }
});

test("a stop during a request ends the load, and the next run asks for that decision again", async () => {
  const records = [1, 2, 3].map((index) => skNssIndexEntry(index));
  const run = runOf(records);
  const plan = planSkCourtIndexLoad(run, []);
  const [first, second, third] = eclis(records);
  const reason = new DOMException("The task was stopped", "AbortError");
  let saved: unknown = null;
  const runOnce = async (stopAt: string | undefined) => {
    const stop = new AbortController();
    const ledger = readSkCourtIndexLoadLedger(run, saved);
    const asked: string[] = [];
    const loaded = await loadSkCourtIndex(
      { texts: textsToAskFor(plan.texts, ledger), sentences: [] },
      3,
      ports({
        signal: stop.signal,
        readDecisionPdf: async (ecli, signal) => {
          asked.push(ecli);
          if (ecli !== stopAt) {
            return await Promise.resolve(Result.ok({ status: "no-document" }));
          }
          const waiting = Promise.withResolvers<undefined>();
          signal.addEventListener("abort", () => {
            waiting.resolve(undefined);
          });
          stop.abort(reason);
          await waiting.promise;
          return Result.err(
            new SkCollectionIssueError({
              message: "Decision document request failed",
              issueUrl: "https://example.test/",
            }),
          );
        },
      }),
    );
    await settleSkCourtIndexLoad(loaded, {
      save: async (result) => {
        saved = structuredClone(extendSkCourtIndexLoadLedger(ledger, result));
        await Promise.resolve();
      },
      releaseLane: () => panic("Only a held run gives the lane back early"),
    });
    return { asked, end: loaded.end, texts: loaded.texts };
  };
  expect(await runOnce(second)).toEqual({
    asked: [String(first), String(second)],
    end: { status: "interrupted", cause: reason },
    texts: [{ ecli: String(first), status: "no-document" }],
  });
  const next = await runOnce(undefined);
  expect(next.asked).toEqual([String(second), String(third)]);
  expect(next.end).toEqual({ status: "finished" });
});

test("the lane is entered once the plan is read, and sees what the run before it saved", async () => {
  const records = [1, 2].map((index) => skNssIndexEntry(index));
  const run = runOf(records);
  const [first, second] = eclis(records);
  const empty = readSkCourtIndexLoadLedger(run, null);
  const log: string[] = [];
  let saved = empty;
  const opened = await openSkCourtIndexLoad(run, {
    readHeld: async () => {
      log.push("plan read");
      return await Promise.resolve([]);
    },
    // Another run ends, and saves its outcomes, while this one waits.
    enterLane: async () => {
      saved = extendSkCourtIndexLoadLedger(empty, {
        texts: [{ ecli: String(first), status: "no-document" }],
        sentences: [],
      });
      log.push("lane entered");
      return await Promise.resolve("lane");
    },
    readSaved: async () => {
      log.push("outcomes read");
      return await Promise.resolve(saved);
    },
  });
  expect(log).toEqual(["plan read", "lane entered", "outcomes read"]);
  expect(eclis(opened.plan.texts)).toEqual([String(first), String(second)]);
  expect(eclis(textsToAskFor(opened.plan.texts, opened.ledger))).toEqual([
    String(second),
  ]);
});

test("a plan whose read fails never enters the lane", async () => {
  const cause = new DOMException("The read was refused", "AbortError");
  const opened = await Result.tryPromise({
    try: async () =>
      await openSkCourtIndexLoad(runOf([skNssIndexEntry()]), {
        readHeld: async () => await Promise.reject(cause),
        enterLane: () => panic("The lane must stay free"),
        readSaved: async () => await Promise.resolve(null),
      }),
    catch: (error) => error,
  });
  expect(opened).toEqual(Result.err(cause));
});
