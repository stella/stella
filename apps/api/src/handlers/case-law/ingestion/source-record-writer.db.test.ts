import { panic, Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { IMPORT_SOURCE_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import { defaultConfig, type VerdictKind } from "@stll/db-load-gate/health";

import { authRelationsPart } from "@/api/db/auth-schema";
import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  caseLawDecisions,
  caseLawDecisionSourceIdentities,
  caseLawRawSweeps,
  caseLawSources,
  relations,
} from "@/api/db/schema";
import { underRenewingSourceLease } from "@/api/handlers/case-law/ingestion/source-record-writer";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { SOURCE_LEASE_LOSS_MESSAGE } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import { SK_COURT_INDEX_VERSION } from "@/api/lib/legal-search/sk-collection-enrichment";
import {
  extendSkCourtIndexLoadLedger,
  loadSkCourtIndex,
  readSkCourtIndexLoadLedger,
  settleSkCourtIndexLoad,
  type SkCourtIndexLoadPorts,
  textsToAskFor,
} from "@/api/scripts/sk-court-index-load-plan";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import {
  skNssIndexEntry,
  skNssIndexPdf,
} from "@/api/tests/helpers/sk-nss-index-fixture";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

const HEARTBEAT_MS = 10 * 60_000;

const connect = (connected: Awaited<ReturnType<typeof createTestPglite>>) =>
  drizzle({
    client: connected,
    relations: { ...relations, ...authRelationsPart },
  });

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof connect>;
let sourceId: SafeId<"caseLawSource">;
let fakeS3: FakeS3;

beforeAll(async () => {
  client = await createTestPglite();
  db = connect(client);
});
afterAll(async () => {
  await client.close();
});

// Every test starts with one unleased source and an empty object store.
beforeEach(async () => {
  await db.execute(
    sql`TRUNCATE TABLE case_law_sources, case_law_decisions, case_law_raw_sweeps CASCADE`,
  );
  sourceId = createSafeId<"caseLawSource">();
  await db.insert(caseLawSources).values({
    id: sourceId,
    adapterKey: IMPORT_SOURCE_KEYS.SK_NSS_INDEX,
    name: "Index",
  });
  fakeS3 = startFakeS3();
});
afterEach(() => {
  fakeS3.stop();
});

test("the source stays leased while the load governor holds the run", async () => {
  const leaseMinutesLeft = async () =>
    (
      await db
        .select({
          minutes: sql<number>`extract(epoch FROM ${caseLawSources.ingestionLeaseExpiresAt} - now())::float8 / 60`,
        })
        .from(caseLawSources)
        .where(eq(caseLawSources.id, sourceId))
    ).at(0)?.minutes ?? null;

  /** The lease's next heartbeat, fired by the test; its deadlines never end. */
  let heartbeat = Promise.withResolvers<() => void>();
  const waitForTimer = async (delayMs: number, signal: AbortSignal) => {
    const timer = Promise.withResolvers<undefined>();
    const fire = () => {
      timer.resolve(undefined);
    };
    signal.addEventListener("abort", fire, { once: true });
    if (delayMs === HEARTBEAT_MS) {
      heartbeat.resolve(fire);
    }
    await timer.promise;
  };

  const verdicts: VerdictKind[] = ["stop"];
  let now = 1_000_000;
  let requests = 0;
  /** What the hold saw at its end. */
  const holds: { requests: number; leased: boolean }[] = [];
  const underLease = underRenewingSourceLease({
    scopedDb: transactionScopedDb(db),
    sourceId,
    signal: new AbortController().signal,
    waitForTimer,
  });
  const ports: SkCourtIndexLoadPorts = {
    readDecisionPdf: async () => {
      requests += 1;
      return await Promise.resolve(Result.ok({ status: "no-document" }));
    },
    portalHoldsEcli: async () => await Promise.resolve(false),
    underTextLease: underLease,
    underSentenceLease: underLease,
    governor: {
      readVerdict: async () =>
        await Promise.resolve({
          kind: verdicts.shift() ?? "normal",
          signals: [],
        }),
      config: { ...defaultConfig, busyWindows: [] },
      clock: () => now,
      sleep: async (milliseconds) => {
        now += milliseconds;
        if (holds.length > 0) {
          return;
        }
        // Most of the lease has run out by the time the heartbeat fires.
        await db
          .update(caseLawSources)
          .set({ ingestionLeaseExpiresAt: sql`now() + interval '2 minutes'` })
          .where(eq(caseLawSources.id, sourceId));
        const fire = await heartbeat.promise;
        heartbeat = Promise.withResolvers();
        fire();
        // The next one is set only once this one's renewal ended.
        await heartbeat.promise;
        const minutes = await leaseMinutesLeft();
        holds.push({ requests, leased: minutes !== null && minutes > 50 });
      },
    },
    onHold: () => undefined,
  };
  const entry = skNssIndexEntry();
  const loaded = await loadSkCourtIndex(
    { texts: [entry], sentences: [] },
    1,
    ports,
  );
  expect(loaded).toEqual({
    end: { status: "finished" },
    texts: [{ ecli: entry.record.ecli, status: "no-document" }],
    sentences: [],
  });
  expect(holds).toEqual([{ requests: 0, leased: true }]);
  expect(requests).toBe(1);
  // Released with the run.
  expect(await leaseMinutesLeft()).toBeNull();
});

const committed = async () => ({
  decisions: await db.select().from(caseLawDecisions),
  identities: await db.select().from(caseLawDecisionSourceIdentities),
  sweeps: await db.select().from(caseLawRawSweeps),
  sources: await db.select().from(caseLawSources),
});

/** Loads one text; `onRawStored` runs once, before the first transaction after its raw file is stored. */
const loadOneText = async (onRawStored: () => Promise<void>) => {
  const entry = skNssIndexEntry(2);
  let rawStored = false;
  const scopedDb: ScopedDb = async (work) => {
    if (!rawStored && fakeS3.requests.some(({ method }) => method === "PUT")) {
      rawStored = true;
      await onRawStored();
    }
    return await transactionScopedDb(db)(work);
  };
  const underLease = underRenewingSourceLease({
    scopedDb,
    sourceId,
    signal: new AbortController().signal,
  });
  const loaded = await loadSkCourtIndex({ texts: [entry], sentences: [] }, 1, {
    readDecisionPdf: async () =>
      await Promise.resolve(
        Result.ok({ status: "read", bytes: skNssIndexPdf() }),
      ),
    portalHoldsEcli: async () => await Promise.resolve(false),
    underTextLease: underLease,
    underSentenceLease: underLease,
    governor: {
      readVerdict: async () =>
        await Promise.resolve({ kind: "normal", signals: [] }),
      config: { ...defaultConfig, busyWindows: [] },
      clock: () => 1_000_000,
      sleep: async () => await Promise.resolve(),
    },
    onHold: () => undefined,
  });
  return { ecli: entry.record.ecli, loaded };
};

test("a record whose source lease moves on between two of its transactions commits nothing more", async () => {
  const atMove: Awaited<ReturnType<typeof committed>>[] = [];
  const { loaded } = await loadOneText(async () => {
    await db
      .update(caseLawSources)
      .set({
        ingestionLeaseToken: createSafeId<"caseLawSourceIngestionLease">(),
      })
      .where(eq(caseLawSources.id, sourceId));
    atMove.push(await committed());
  });
  expect(loaded).toEqual({
    end: {
      status: "interrupted",
      cause: expect.objectContaining({
        message: SOURCE_LEASE_LOSS_MESSAGE.rejected,
      }),
    },
    texts: [],
    sentences: [],
  });
  const atEnd = await committed();
  expect(atMove).toEqual([atEnd]);
  expect(atEnd.decisions).toEqual([]);
});

test("a record is written whole while the run keeps its source", async () => {
  const { ecli, loaded } = await loadOneText(
    async () => await Promise.resolve(),
  );
  expect(loaded).toMatchObject({
    end: { status: "finished" },
    texts: [{ ecli, status: "written" }],
  });
  expect((await committed()).decisions).toHaveLength(1);
});

test("a text another run stored after the plan was read is not stored twice", async () => {
  const unmoved = async () => await Promise.resolve();
  await loadOneText(unmoved);
  const stored = await committed();
  // The same plan again: it still lists the text the first load stored.
  const { ecli, loaded } = await loadOneText(unmoved);
  expect(loaded.texts).toEqual([{ ecli, status: "written" }]);
  const { decisions, identities } = await committed();
  expect(decisions.map(({ id }) => id)).toEqual(
    stored.decisions.map(({ id }) => id),
  );
  expect(decisions).toHaveLength(1);
  expect(identities).toEqual(stored.identities);
});

test.each(["claim", "release"] as const)(
  "a database error at a lease's %s ends the load with that cause and keeps what it loaded",
  async (failsAt) => {
    const entry = skNssIndexEntry();
    const cause = new DOMException("The connection was closed", "NetworkError");
    let releases = false;
    const leaseWith = (scopedDb: ScopedDb) =>
      underRenewingSourceLease({
        scopedDb,
        sourceId,
        signal: new AbortController().signal,
      });
    const underTextLease = leaseWith(async (work) => {
      if (failsAt === "release" && releases) {
        throw cause;
      }
      return await transactionScopedDb(db)(work);
    });
    const loaded = await loadSkCourtIndex(
      { texts: [entry], sentences: [entry] },
      1,
      {
        readDecisionPdf: async () => {
          releases = true;
          return await Promise.resolve(Result.ok({ status: "no-document" }));
        },
        portalHoldsEcli: async () => await Promise.resolve(false),
        underTextLease,
        underSentenceLease: leaseWith(async () => await Promise.reject(cause)),
        governor: {
          readVerdict: async () =>
            await Promise.resolve({ kind: "normal", signals: [] }),
          config: { ...defaultConfig, busyWindows: [] },
          clock: () => 1_000_000,
          sleep: async () => await Promise.resolve(),
        },
        onHold: () => undefined,
      },
    );
    const run = {
      status: "complete" as const,
      version: SK_COURT_INDEX_VERSION,
      total: 1,
      entries: [entry],
      unknownFields: [],
      completedOn: "2026-01-02",
    };
    let ledger = readSkCourtIndexLoadLedger(run, null);
    await settleSkCourtIndexLoad(loaded, {
      save: async (result) => {
        ledger = extendSkCourtIndexLoadLedger(ledger, result);
        await Promise.resolve();
      },
      releaseLane: () => panic("Only a held run gives the lane back early"),
    });
    expect(loaded.end).toEqual({ status: "interrupted", cause });
    expect(loaded.texts).toEqual([
      { ecli: entry.record.ecli, status: "no-document" },
    ]);
    // The next run no longer asks for the text this one settled.
    expect(textsToAskFor([entry], ledger)).toEqual([]);
  },
);
