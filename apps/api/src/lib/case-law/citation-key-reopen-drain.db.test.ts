import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { asc, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { rejectionOf } from "@stll/property-testing/rejection";

import {
  caseLawCitationKeyReopens,
  caseLawCitations,
  caseLawDecisions,
  caseLawSources,
} from "@/api/db/schema";
import { type SafeId, toSafeId } from "@/api/lib/branded-types";
import { CITATION_COURT_COUNTRIES } from "@/api/lib/case-law/citation-court-country";
import {
  runCitationGraphTransaction,
  setCitationGraphGateModeForTesting,
} from "@/api/lib/case-law/citation-graph-transaction";
import { citationReaches } from "@/api/lib/case-law/citation-jurisdiction-policy";
import { enqueueCitationKeyReopens } from "@/api/lib/case-law/citation-key-reopen";
import {
  claimNextKeyReopen,
  drainKeyReopenPage,
  HOLDER_SEEK_SIZE,
} from "@/api/lib/case-law/citation-key-reopen-drain";
import {
  CITATION_RESOLUTION_RULE,
  CITATION_RESOLUTION_STATUS,
} from "@/api/lib/case-law/citation-resolution-status";
import {
  writeDecisionResolution,
  writtenDecisions,
} from "@/api/lib/case-law/decision-resolution-write";
import { lockCaseLawDecisionRowsForRemoval } from "@/api/lib/db/aggregate-lock";
import { citationFixtureKeyOf } from "@/api/tests/helpers/citation-fixtures";
import { drainTestCitationKeyReopens } from "@/api/tests/helpers/citation-key-reopen";
import {
  testTransaction,
  transactionScopedDb,
} from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

const SOURCE = toSafeId<"caseLawSource">(
  "10000000-0000-7000-8000-000000000001",
);
const HOT_KEY = "31cdo/7/2020";
const OTHER_KEY = "32cdo/5/2020";
const EARLY_DATE = "2020-02-01";
const LATE_DATE = "2020-04-01";
const PAGE_SIZE = 2;
const STATUS = CITATION_RESOLUTION_STATUS;
const INDEX_NAME = "case_law_citations_reopenable_match_key_page_idx";

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;

beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client });
  await db.insert(caseLawSources).values({
    id: SOURCE,
    adapterKey: "cz-ns",
    name: "Nejvyšší soud",
  });
});

afterAll(async () => {
  await client.close();
});

beforeEach(async () => {
  await db.delete(caseLawCitationKeyReopens).where(sql`true`);
  await db
    .delete(caseLawDecisions)
    .where(eq(caseLawDecisions.sourceId, SOURCE));
});

const decisionId = (ordinal: number) =>
  toSafeId<"caseLawDecision">(
    `20000000-0000-7000-8000-${String(ordinal).padStart(12, "0")}`,
  );
const citationId = (ordinal: number) =>
  toSafeId<"caseLawCitation">(
    `30000000-0000-7000-8000-${String(ordinal).padStart(12, "0")}`,
  );
const decision = (
  ordinal: number,
  decisionDate: string | null,
  citationKey: string,
) => ({
  id: decisionId(ordinal),
  sourceId: SOURCE,
  caseNumber: citationKey,
  citationKey,
  decisionDate,
  court: "Nejvyšší soud",
  country: "CZE",
  language: "cs",
});

const writeHolder = async (ordinal: number, date: string | null) => {
  const holder = decision(
    ordinal,
    date,
    ordinal % 2 === 0 ? HOT_KEY : "31cdo/7/20",
  );
  return await runCitationGraphTransaction(
    transactionScopedDb(db),
    async (tx) =>
      writeDecisionResolution(tx, [holder.id], async (writeTx) => {
        await writeTx.insert(caseLawDecisions).values(holder);
        return { value: holder.id, written: writtenDecisions([holder]) };
      }),
  );
};

const enqueue = async (decisionDate = EARLY_DATE) =>
  await runCitationGraphTransaction(transactionScopedDb(db), async (tx) =>
    enqueueCitationKeyReopens(tx, [
      {
        decisionId: decisionId(999),
        citationKey: HOT_KEY,
        jurisdiction: "CZE",
        decisionDate,
      },
    ]),
  );

const queue = async () =>
  await db
    .select()
    .from(caseLawCitationKeyReopens)
    .orderBy(asc(caseLawCitationKeyReopens.id));

const claim = async () =>
  await db.transaction(async (tx) => claimNextKeyReopen(testTransaction(tx)));

const claimed = async () =>
  (await claim()) ?? expect.unreachable("key reopen should be claimable");

const page = async (reservation: Awaited<ReturnType<typeof claimed>>) =>
  await db.transaction(async (tx) =>
    drainKeyReopenPage(testTransaction(tx), reservation, { size: PAGE_SIZE }),
  );

const drain = async () => {
  const ids: SafeId<"caseLawCitation">[] = [];
  for (let steps = 0; steps < 40; steps += 1) {
    // db-await-in-loop: each claim and page commits its cursor before the next page.
    const reservation = await claim();
    if (reservation === null) {
      expect(await queue()).toEqual([]);
      return ids.toSorted();
    }
    const result = await page(reservation);
    if (result.type !== "paged") {
      return expect.unreachable(`Unexpected drain outcome: ${result.type}`);
    }
    expect(result.reopened).toBeLessThanOrEqual(PAGE_SIZE);
    ids.push(...result.citationIds);
  }
  return expect.unreachable("Every bounded page should advance the scan");
};

const negative = (ordinal: number, citer: number, key = HOT_KEY) => ({
  id: citationId(ordinal),
  citingDecisionId: decisionId(citer),
  citationText: "31 Cdo 7/2020",
  citationKey: citationFixtureKeyOf(key),
  resolutionStatus: ordinal % 2 === 0 ? STATUS.UNMATCHED : STATUS.AMBIGUOUS,
});

const linked = (ordinal: number, citer: number, holder: number) => ({
  ...negative(ordinal, citer),
  citedDecisionId: decisionId(holder),
  resolutionStatus: STATUS.RESOLVED,
  resolutionRuleId: CITATION_RESOLUTION_RULE.UNIQUE_KEY,
});

test("ten decision writes coalesce folded keys and preserve the exact contest and revive set across pages", async () => {
  await db
    .insert(caseLawDecisions)
    .values([
      decision(10, "2024-01-01", OTHER_KEY),
      decision(11, "2019-01-01", OTHER_KEY),
      decision(12, "2020-03-01", OTHER_KEY),
      decision(13, "2020-01-01", HOT_KEY),
    ]);
  const hits = [
    linked(1, 10, 13),
    linked(2, 10, 13),
    linked(3, 10, 13),
    negative(4, 10),
    negative(5, 10),
    negative(6, 12),
  ];
  const tooOld = negative(7, 11);
  const unrelated = negative(8, 10, OTHER_KEY);
  await db.insert(caseLawCitations).values([...hits, tooOld, unrelated]);

  for (let ordinal = 20; ordinal < 30; ordinal += 1) {
    // db-await-in-loop: each holder arrives through its own committed write.
    const { reopened } = await writeHolder(
      ordinal,
      ordinal === 20 ? LATE_DATE : EARLY_DATE,
    );
    expect(reopened.reopened).toBe(0);
  }
  expect(await queue()).toMatchObject([
    { phase: "queued", matchKey: "31cdo/7/20", decisionDate: EARLY_DATE },
  ]);

  expect(await drain()).toEqual(hits.map(({ id }) => id).toSorted());
  expect(await drain()).toEqual([]);
  expect(
    await db
      .select({ id: caseLawCitations.id })
      .from(caseLawCitations)
      .where(eq(caseLawCitations.resolutionStatus, STATUS.UNMATCHED)),
  ).toContainEqual({ id: unrelated.id });
  expect(
    (
      await db
        .select()
        .from(caseLawCitations)
        .where(eq(caseLawCitations.id, tooOld.id))
    ).at(0),
  ).toMatchObject({ resolutionStatus: tooOld.resolutionStatus });

  await writeHolder(32, EARLY_DATE);
  await writeHolder(30, null);
  await writeHolder(31, LATE_DATE);
  expect(await queue()).toMatchObject([
    { phase: "queued", decisionDate: null, earliestKnownDate: EARLY_DATE },
  ]);
});

test("bounded uncited batches advance to a cited holder and the negative tail", async () => {
  const batches = 4;
  const last = batches * HOLDER_SEEK_SIZE;
  const citer = last + 10;
  const target = last + 3;
  await db
    .insert(caseLawDecisions)
    .values([
      decision(citer, "2024-01-01", OTHER_KEY),
      ...Array.from({ length: target + 1 }, (_, index) =>
        decision(
          index + 1,
          index < HOLDER_SEEK_SIZE + 1 ? EARLY_DATE : null,
          HOT_KEY,
        ),
      ),
    ]);
  await db
    .insert(caseLawCitations)
    .values([
      linked(1, citer, target),
      negative(2, citer),
      negative(3, citer, OTHER_KEY),
    ]);
  await enqueue();
  for (let batch = 1; batch <= batches; batch += 1) {
    // db-await-in-loop: check the persisted position after each independent step.
    expect(await page(await claimed())).toMatchObject({
      type: "paged",
      reopened: 0,
      drained: false,
    });
    expect(await queue()).toMatchObject([
      { phase: "contest", holderId: decisionId(batch * HOLDER_SEEK_SIZE) },
    ]);
  }
  expect(await page(await claimed())).toMatchObject({
    citationIds: [citationId(1)],
    drained: false,
  });
  expect(await page(await claimed())).toMatchObject({
    citationIds: [],
    drained: false,
  });
  // The contested link is ambiguous among these holders, so the negative
  // tail holds it too, already decided.
  expect(await page(await claimed())).toMatchObject({
    citationIds: [citationId(2)],
    drained: false,
  });
  expect(await page(await claimed())).toMatchObject({
    citationIds: [],
    drained: true,
  });
  expect(await claim()).toBeNull();
});

test("an active scan keeps its cursor while a widened successor coalesces", async () => {
  await db
    .insert(caseLawDecisions)
    .values([
      decision(10, "2024-01-01", OTHER_KEY),
      decision(13, "2020-01-01", HOT_KEY),
    ]);
  const citations = [linked(1, 10, 13), linked(2, 10, 13), linked(3, 10, 13)];
  await db.insert(caseLawCitations).values(citations);
  await enqueue(LATE_DATE);
  const first = await page(await claimed());
  expect(first).toMatchObject({
    type: "paged",
    reopened: PAGE_SIZE,
    drained: false,
  });
  const active = (await queue()).at(0) ?? expect.unreachable();
  expect(active).toMatchObject({
    phase: "contest",
    cursorCitationId: citationId(2),
  });
  await enqueue(EARLY_DATE);
  await enqueue(LATE_DATE);
  expect(await queue()).toEqual([
    active,
    expect.objectContaining({ phase: "queued", decisionDate: EARLY_DATE }),
  ]);
  expect(await page(await claimed())).toMatchObject({
    citationIds: [citationId(3)],
    drained: false,
  });
  // The successor starts over: its wider date can answer every link again.
  expect(await drain()).toEqual(citations.map(({ id }) => id));
});

test("a holder removed between pages leaves the walk at its position and the finished key leaves the queue", async () => {
  await db
    .insert(caseLawDecisions)
    .values([
      decision(10, "2024-01-01", OTHER_KEY),
      decision(13, "2020-01-01", HOT_KEY),
      decision(14, "2020-01-02", HOT_KEY),
    ]);
  await db
    .insert(caseLawCitations)
    .values([
      linked(1, 10, 13),
      linked(2, 10, 13),
      linked(3, 10, 13),
      linked(4, 10, 14),
      negative(5, 10),
    ]);
  await enqueue();
  expect(await page(await claimed())).toMatchObject({
    citationIds: [citationId(1), citationId(2)],
    drained: false,
  });
  expect(await queue()).toMatchObject([
    { phase: "contest", holderId: decisionId(13) },
  ]);
  await db
    .delete(caseLawDecisions)
    .where(eq(caseLawDecisions.id, decisionId(13)));

  expect(await drain()).toEqual([citationId(4), citationId(5)]);
  expect(await queue()).toEqual([]);
});

test("a full page of date-filtered candidates advances to the reachable tail", async () => {
  await db
    .insert(caseLawDecisions)
    .values([
      decision(10, "2024-01-01", OTHER_KEY),
      decision(11, "2019-01-01", OTHER_KEY),
    ]);
  const filtered = [negative(1, 11), negative(2, 11)];
  const reachable = negative(3, 10);
  await db.insert(caseLawCitations).values([...filtered, reachable]);
  await enqueue();
  const visited = [];
  for (let steps = 0; steps < 5; steps += 1) {
    // db-await-in-loop: each page resumes from the last committed cursor.
    const result = await page(await claimed());
    visited.push(result);
    const row = (await queue()).at(0);
    if (row?.cursorCitationId === citationId(2)) {
      break;
    }
  }
  expect((await queue()).at(0)).toMatchObject({
    phase: "revive",
    cursorCitationId: citationId(2),
  });
  expect(visited.at(-1)).toMatchObject({
    type: "paged",
    reopened: 0,
    drained: false,
  });
  expect(await drain()).toEqual([reachable.id]);
});

test("a reclaimed reservation fences the worker that crashed before its page", async () => {
  await enqueue();
  const stale = await claimed();
  expect(await queue()).toHaveLength(1);
  expect(await claim()).toBeNull();
  await db
    .update(caseLawCitationKeyReopens)
    .set({ nextAttemptAt: sql`now() - interval '1 second'` })
    .where(eq(caseLawCitationKeyReopens.id, Number(stale.id)));
  const current = await claimed();
  expect(current).toEqual({ id: stale.id, version: stale.version + 1 });
  expect(await page(stale)).toEqual({ type: "gone" });
  expect(await queue()).toHaveLength(1);
  expect(await page(current)).toMatchObject({ type: "paged" });
  await drain();
});

test("a failed page rolls back both citation changes and cursor or acknowledgement", async () => {
  await db
    .insert(caseLawDecisions)
    .values([
      decision(10, "2024-01-01", OTHER_KEY),
      decision(11, "2019-01-01", OTHER_KEY),
    ]);
  const hit = negative(3, 10);
  await db
    .insert(caseLawCitations)
    .values([negative(1, 11), negative(2, 11), hit]);
  await enqueue();

  expect(await page(await claimed())).toMatchObject({
    type: "paged",
    reopened: 0,
    drained: false,
  });
  const reservation = await claimed();
  const before = await queue();
  expect(before.at(0)).toMatchObject({
    phase: "revive",
    cursorCitationId: citationId(2),
  });
  const faultedPage = db.transaction(async (tx) => {
    await tx.execute(sql`
      CREATE FUNCTION pg_temp.refuse_key_reopen_ack() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM case_law_citations
          WHERE resolution_status = 'pending' OR resolution_attempted_at IS NOT NULL
        ) THEN
          RAISE EXCEPTION 'acknowledgement preceded citation changes';
        END IF;
        RAISE EXCEPTION 'citation key reopen acknowledgement fault';
      END
      $$
    `);
    await tx.execute(sql`
      CREATE TRIGGER refuse_key_reopen_ack
      BEFORE DELETE ON case_law_citation_key_reopens
      FOR EACH ROW EXECUTE FUNCTION pg_temp.refuse_key_reopen_ack()
    `);
    await drainKeyReopenPage(testTransaction(tx), reservation, {
      size: PAGE_SIZE,
    });
  });
  expect(await rejectionOf(faultedPage)).toMatchObject({
    cause: expect.objectContaining({
      message: "citation key reopen acknowledgement fault",
    }),
  });
  expect(await queue()).toEqual(before);
  expect(
    (
      await db
        .select()
        .from(caseLawCitations)
        .where(eq(caseLawCitations.id, hit.id))
    ).at(0),
  ).toMatchObject({
    resolutionStatus: hit.resolutionStatus,
    resolutionAttemptedAt: null,
  });

  const uncommittedPage = db.transaction(async (tx) => {
    const result = await drainKeyReopenPage(testTransaction(tx), reservation, {
      size: PAGE_SIZE,
    });
    expect(result).toMatchObject({
      type: "paged",
      citationIds: [hit.id],
      drained: true,
    });
    tx.rollback();
  });
  expect(await rejectionOf(uncommittedPage)).toMatchObject({
    message: "Rollback",
  });
  expect(await queue()).toEqual(before);
  expect(
    (
      await db
        .select()
        .from(caseLawCitations)
        .where(eq(caseLawCitations.id, hit.id))
    ).at(0),
  ).toMatchObject({ resolutionStatus: hit.resolutionStatus });
  expect(await page(reservation)).toMatchObject({
    type: "paged",
    citationIds: [hit.id],
    drained: true,
  });
  expect(await queue()).toEqual([]);
  expect(await page(reservation)).toEqual({ type: "gone" });
});

test("the drain refuses an exclusive upgrade from a shared graph transaction", async () => {
  await enqueue();
  const reservation = await claimed();
  const restore = setCitationGraphGateModeForTesting("shared");
  try {
    const upgrade = runCitationGraphTransaction(
      transactionScopedDb(db),
      async (tx) => drainKeyReopenPage(tx, reservation, { size: PAGE_SIZE }),
    );
    expect(String(await rejectionOf(upgrade))).toContain(
      "asked for exclusive admission",
    );
    expect(await queue()).toHaveLength(1);
  } finally {
    restore();
  }
});

test("PGlite records the index size and the drain pauses while it is missing", async () => {
  await db
    .insert(caseLawDecisions)
    .values(decision(10, "2024-01-01", OTHER_KEY));
  await db
    .insert(caseLawCitations)
    .values(Array.from({ length: 256 }, (_, ordinal) => negative(ordinal, 10)));
  await enqueue();
  const size = await db.execute<{ bytes: number }>(sql`
    SELECT pg_relation_size(${INDEX_NAME}::regclass)::int AS bytes
  `);
  const bytes = size.rows.at(0)?.bytes ?? expect.unreachable();
  expect(bytes).toBeGreaterThan(0);
  process.stdout.write(
    `citation key reopen index: ${bytes} bytes for 256 rows\n`,
  );

  const missingIndex = db.transaction(async (tx) => {
    await tx.execute(sql`DROP INDEX ${sql.identifier(INDEX_NAME)}`);
    expect(await claimNextKeyReopen(testTransaction(tx))).toBeNull();
    tx.rollback();
  });
  expect(await rejectionOf(missingIndex)).toMatchObject({
    message: "Rollback",
  });
  expect(await queue()).toHaveLength(1);
  expect(await claimed()).toMatchObject({ version: 1 });
});

const redate = async (
  holder: ReturnType<typeof decision>,
  decisionDate: string,
) =>
  await runCitationGraphTransaction(transactionScopedDb(db), async (tx) => {
    await lockCaseLawDecisionRowsForRemoval({ tx, decisionIds: [holder.id] });
    return await writeDecisionResolution(tx, [holder.id], async (writeTx) => {
      await writeTx
        .update(caseLawDecisions)
        .set({ decisionDate })
        .where(eq(caseLawDecisions.id, holder.id));
      return {
        value: holder.id,
        written: writtenDecisions([holder]),
      };
    });
  });

test("a write that may change what the statistics count is refused without its neighbours' rows", async () => {
  const holder = decision(900, EARLY_DATE, OTHER_KEY);
  await writeHolder(900, EARLY_DATE);
  let writes = 0;
  const redateUnlocked = async (options?: { countedInputs: "kept" }) =>
    await rejectionOf(
      runCitationGraphTransaction(transactionScopedDb(db), async (tx) =>
        writeDecisionResolution(
          tx,
          [holder.id],
          async (writeTx) => {
            writes += 1;
            await writeTx
              .update(caseLawDecisions)
              .set({ decisionDate: LATE_DATE })
              .where(eq(caseLawDecisions.id, holder.id));
            return { value: holder.id, written: writtenDecisions([holder]) };
          },
          options,
        ),
      ),
    );
  // Refused before the write runs, so it never waits for a neighbour.
  expect(String(await redateUnlocked())).toContain(
    "lockCaseLawDecisionRowsForRemoval",
  );
  expect(writes).toBe(0);
  // A write that declares it keeps them is held to it.
  expect(String(await redateUnlocked({ countedInputs: "kept" }))).toContain(
    "declared that it keeps",
  );
  expect(writes).toBe(1);
  const dateOf = async () =>
    await db
      .select({ decisionDate: caseLawDecisions.decisionDate })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.id, holder.id));
  expect(await dateOf()).toEqual([{ decisionDate: EARLY_DATE }]);
  await redate(holder, LATE_DATE);
  expect(await dateOf()).toEqual([{ decisionDate: LATE_DATE }]);
});

const linksTo = async (ordinal: number) =>
  await db
    .select({
      id: caseLawCitations.id,
      status: caseLawCitations.resolutionStatus,
    })
    .from(caseLawCitations)
    .where(eq(caseLawCitations.citedDecisionId, decisionId(ordinal)))
    .orderBy(asc(caseLawCitations.id));

test.each([
  { name: "one changed holder", redatedTwin: false, contested: 0 },
  { name: "several changed holders", redatedTwin: true, contested: 3 },
])(
  "a link that still holds never disappears between pages: $name",
  async ({ redatedTwin, contested }) => {
    const holder = decision(20, "2020-06-01", HOT_KEY);
    // Only the first holder predates the citing decision, so every link holds.
    const twin = decision(21, "2024-06-01", HOT_KEY);
    await db
      .insert(caseLawDecisions)
      .values([decision(10, "2022-01-01", OTHER_KEY), holder, twin]);
    const links = [linked(1, 10, 20), linked(2, 10, 20), linked(3, 10, 20)];
    await db.insert(caseLawCitations).values(links);
    await redate(holder, "2021-06-01");
    if (redatedTwin) {
      await redate(twin, "2024-07-01");
    }
    expect(await queue()).toMatchObject([
      { soleHolderId: redatedTwin ? null : holder.id },
    ]);
    const kept = links.map(({ id }) => ({ id, status: STATUS.RESOLVED }));
    expect(await linksTo(20)).toEqual(kept);
    let reopened = 0;
    for (
      let reservation = await claim();
      reservation !== null;
      reservation = await claim()
    ) {
      // db-await-in-loop: a reader can look between any two committed pages.
      const result = await page(reservation);
      if (result.type !== "paged") {
        return expect.unreachable(`Unexpected drain outcome: ${result.type}`);
      }
      expect(result.settled).toBe(result.reopened);
      reopened += result.reopened;
      expect(await linksTo(20)).toEqual(kept);
    }
    expect(reopened).toBe(contested);
    expect(await queue()).toEqual([]);
    return undefined;
  },
);

test("a holder arriving beside an unchanged one contests its links", async () => {
  await db
    .insert(caseLawDecisions)
    .values([
      decision(10, "2024-01-01", OTHER_KEY),
      decision(20, "2020-06-01", HOT_KEY),
    ]);
  await db.insert(caseLawCitations).values(linked(1, 10, 20));
  await writeHolder(22, "2020-07-01");
  expect(await drain()).toEqual([citationId(1)]);
  expect(await linksTo(20)).toEqual([]);
});

test("coalesced holders reopen exactly what each could answer alone", async () => {
  const dates = ["1970-01-01", "1980-01-01", "1993-01-01", "2000-01-01", null];
  const citers = (["CZE", "SVK"] as const).flatMap((country, side) =>
    ["1965-01-01", "1975-01-01", "1985-01-01", "1995-01-01", null].map(
      (decisionDate, index) => ({
        ...decision(100 + side * 10 + index, decisionDate, OTHER_KEY),
        country,
        language: country === "CZE" ? "cs" : "sk",
      }),
    ),
  );
  await db.insert(caseLawDecisions).values(citers);
  const pairs = dates.flatMap((first, index) =>
    dates.slice(index).map((second) => [first, second] as const),
  );
  const marks = [null, ...CITATION_COURT_COUNTRIES];
  let ordinal = 0;
  const cases = pairs.flatMap((holders, pair) =>
    citers.flatMap((citer) =>
      marks.map((courtCountry) => {
        ordinal += 1;
        return {
          holders,
          citer,
          courtCountry,
          row: {
            ...negative(ordinal, 0, `41cdo/${pair + 1}/2020`),
            citingDecisionId: citer.id,
            citedCourtCountry: courtCountry,
          },
        };
      }),
    ),
  );
  await db.insert(caseLawCitations).values(cases.map(({ row }) => row));
  for (const [pair, holders] of pairs.entries()) {
    for (const [holder, decisionDate] of holders.entries()) {
      // db-await-in-loop: each holder changes in a write of its own.
      await runCitationGraphTransaction(transactionScopedDb(db), async (tx) =>
        enqueueCitationKeyReopens(tx, [
          {
            decisionId: decisionId(1000 + holder),
            citationKey: `41cdo/${pair + 1}/2020`,
            jurisdiction: "CZE",
            decisionDate,
          },
        ]),
      );
    }
  }
  expect(await queue()).toHaveLength(pairs.length);
  const answered = cases.filter(({ holders, citer, courtCountry }) =>
    holders.some(
      (decisionDate) =>
        citationReaches({
          citing: citer.country,
          courtCountry,
          identifierType: null,
          holder: { jurisdiction: "CZE", decisionDate },
        }) &&
        (decisionDate === null ||
          citer.decisionDate === null ||
          citer.decisionDate >= decisionDate),
    ),
  );
  expect(answered.length).toBeGreaterThan(0);
  expect(answered.length).toBeLessThan(cases.length);
  const { citationIds } = await drainTestCitationKeyReopens(db);
  expect(citationIds.toSorted()).toEqual(
    answered.map(({ row }) => row.id).toSorted(),
  );
});

test("a page leaves the planner settings as it found them", async () => {
  await db
    .insert(caseLawDecisions)
    .values(decision(10, "2024-01-01", OTHER_KEY));
  await db.insert(caseLawCitations).values(negative(1, 10));
  await enqueue();
  const reservation = await claimed();
  await db.transaction(async (tx) => {
    const settings = async () =>
      (
        await tx.execute(sql`
          SELECT name, setting FROM pg_settings
           WHERE name IN ('enable_sort', 'enable_incremental_sort') ORDER BY name
        `)
      ).rows;
    const before = await settings();
    expect(
      await drainKeyReopenPage(testTransaction(tx), reservation, {
        size: PAGE_SIZE,
      }),
    ).toMatchObject({ reopened: 1 });
    expect(await settings()).toEqual(before);
  });
});

test("a scan decides again only what was decided before it began, to the microsecond", async () => {
  await db
    .insert(caseLawDecisions)
    .values([1, 2, 3].map((n) => decision(n + 9, "2024-01-01", OTHER_KEY)));
  await db
    .insert(caseLawCitations)
    .values([1, 2, 3].map((n) => negative(n, n + 9)));
  await enqueue();
  const first = await db.transaction(async (tx) => {
    const reservation = await claimNextKeyReopen(testTransaction(tx));
    return reservation === null
      ? expect.unreachable()
      : await drainKeyReopenPage(testTransaction(tx), reservation, { size: 1 });
  });
  expect(first).toMatchObject({ citationIds: [citationId(1)], drained: false });
  // The rest of the key, decided around the instant the scan recorded.
  await db.execute(sql`
    UPDATE case_law_citations c
       SET resolution_attempted_at = s.activated_at
           - CASE WHEN c.id = ${citationId(2)}::uuid
                  THEN interval '1 microsecond' ELSE interval '0' END
      FROM case_law_citation_key_reopens s
     WHERE c.id IN (${citationId(2)}::uuid, ${citationId(3)}::uuid)
  `);
  expect((await drainTestCitationKeyReopens(db)).citationIds).toEqual([
    citationId(2),
  ]);
});
