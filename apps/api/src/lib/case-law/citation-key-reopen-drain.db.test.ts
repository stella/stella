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
import {
  runCitationGraphTransaction,
  setCitationGraphGateModeForTesting,
} from "@/api/lib/case-law/citation-graph-transaction";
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
import { citationFixtureKeyOf } from "@/api/tests/helpers/citation-fixtures";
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
      { citationKey: HOT_KEY, jurisdiction: "CZE", decisionDate },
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
  expect(await page(await claimed())).toMatchObject({
    citationIds: [citationId(2)],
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
  expect(await drain()).toEqual([citationId(3)]);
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
