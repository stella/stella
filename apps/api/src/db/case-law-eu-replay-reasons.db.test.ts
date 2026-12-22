import type { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import path from "node:path";

import { rejectionOf } from "@stll/property-testing/rejection";

import {
  CASE_LAW_DECISION_ALIAS_PAIR_KIND,
  caseLawDecisionAliases,
  caseLawDecisions,
  caseLawReplayBatches,
  caseLawReplayBlocked,
  caseLawSources,
} from "@/api/db/schema";
import { BACKGROUND_REPLAY_PREVIEW_SUFFIX } from "@/api/handlers/case-law/ingestion/replay";
import { REPLAY_ROW_OUTCOME } from "@/api/handlers/case-law/ingestion/replay-failure";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import { installPgliteMigration } from "@/api/tests/pglite-schema";
import { createTestPglite } from "@/api/tests/pglite-test-db";

const MIGRATION_PATH = path.resolve(
  import.meta.dir,
  "../../drizzle/20261222015821_case_law_eu_replay_reasons/migration.sql",
);
const RAW_KEY = "raw/current";
const EARLIER_RAW_KEY = "raw/earlier";
const VERSION = 37;

type DecisionId = SafeId<"caseLawDecision">;
type Receipt = Omit<
  typeof caseLawReplayBlocked.$inferInsert,
  "decisionId" | "sourceId"
>;
type Batch = Pick<
  typeof caseLawReplayBatches.$inferInsert,
  "failureCode" | "outcome" | "status"
> &
  Partial<typeof caseLawReplayBatches.$inferInsert>;

let client: PGlite;
let db: ReturnType<typeof drizzle>;
const sourceId = createSafeId<"caseLawSource">();

beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client });
  await installPgliteMigration({ db, migrationPath: MIGRATION_PATH });
  await db
    .insert(caseLawSources)
    .values(caseLawSourceRow({ id: sourceId, adapterKey: "replay-reasons" }));
});

afterAll(async () => {
  await client.close();
});

const rejected = {
  sourceRawS3Key: RAW_KEY,
  parserVersionTo: VERSION,
  outcome: "rejected",
  reason: "no-document",
} as const satisfies Receipt;
const exhausted = {
  status: "retry-exhausted",
  failureCode: "adapter-exception",
  outcome: REPLAY_ROW_OUTCOME.RETRYABLE,
  retryAt: new Date("2026-12-16T00:00:00Z"),
} as const satisfies Batch;

type DecisionOptions = {
  row?: Partial<typeof caseLawDecisions.$inferInsert>;
  receipts?: readonly Receipt[];
  batches?: readonly Batch[];
};

const addDecision = async ({
  row = {},
  receipts = [],
  batches = [],
}: DecisionOptions): Promise<DecisionId> => {
  const id = createSafeId<"caseLawDecision">();
  await db.insert(caseLawDecisions).values({
    id,
    sourceId,
    country: "EU",
    court: "Court of Justice",
    caseNumber: `C-1/26 ${id}`,
    language: "en",
    sourceRawS3Key: RAW_KEY,
    ...row,
  });
  for (const receipt of receipts) {
    await db
      .insert(caseLawReplayBlocked)
      .values({ ...receipt, decisionId: id, sourceId });
  }
  for (const [index, batch] of batches.entries()) {
    await db.insert(caseLawReplayBatches).values({
      id: `${id}:${index}`,
      sourceId,
      firstDecisionId: id,
      lastDecisionId: id,
      parserVersionTo: VERSION,
      sourceRawS3Key: RAW_KEY,
      budgetDay: "2026-12-15",
      attempted: 1,
      gateVerdict: { kind: "normal", signals: [] },
      ...batch,
    });
  }
  return id;
};

const readAs = async (role: string, ids: readonly string[]) =>
  await db.transaction(async (tx) => {
    await tx.execute(sql.raw(`SET LOCAL ROLE ${role}`));
    const { rows } = await tx.execute(
      sql`SELECT * FROM public.case_law_eu_replay_reasons(${sql.param(`{${ids.join(",")}}`)}::uuid[])`,
    );
    return rows;
  });

const reasonOf = async (options: DecisionOptions) => {
  const id = await addDecision(options);
  const rows = await readAs("stella_ingestion", [id]);
  return rows.map((row) => {
    expect(row).toEqual({
      decision_id: id,
      parser_version: expect.any(Number),
      reason: expect.any(String),
    });
    return [row["parser_version"], row["reason"]];
  });
};

test("the function returns only the decision, the parser version and the reason", async () => {
  const { rows } = await db.execute(sql`
    SELECT pg_catalog.pg_get_function_result(oid) AS result,
      prosecdef AS definer, proconfig AS settings
    FROM pg_catalog.pg_proc
    WHERE oid = 'public.case_law_eu_replay_reasons(uuid[])'::regprocedure
  `);
  expect(rows).toEqual([
    {
      result: "TABLE(decision_id uuid, parser_version integer, reason text)",
      definer: true,
      settings: ["search_path=pg_catalog, pg_temp"],
    },
  ]);
});

test("a terminal receipt, a failed attempt and a held row each give their reason", async () => {
  expect(await reasonOf({ receipts: [rejected] })).toEqual([
    [VERSION, "no-document"],
  ]);
  expect(await reasonOf({ batches: [exhausted] })).toEqual([
    [VERSION, "adapter-exception"],
  ]);
  expect(
    await reasonOf({
      batches: [
        {
          status: "blocked",
          outcome: REPLAY_ROW_OUTCOME.HELD_UNTIL_COMPLETE,
          blocked: 1,
        },
      ],
    }),
  ).toEqual([[VERSION, "held-until-complete"]]);
});

test("the newest parser version answers, and a terminal receipt stands over an attempt", async () => {
  expect(
    await reasonOf({
      receipts: [
        { ...rejected, parserVersionTo: VERSION - 1, reason: "supplement" },
      ],
      batches: [exhausted],
    }),
  ).toEqual([[VERSION, "adapter-exception"]]);
  expect(
    await reasonOf({ receipts: [rejected], batches: [exhausted] }),
  ).toEqual([[VERSION, "no-document"]]);
  expect(
    await reasonOf({
      receipts: [
        { ...rejected, parserVersionTo: VERSION - 1 },
        { ...rejected, outcome: "changed", reason: null },
      ],
      batches: [exhausted],
    }),
  ).toEqual([]);
});

test("at one parser version the newest shared text rule epoch answers", async () => {
  const written = { ...rejected, outcome: "changed", reason: null } as const;
  for (const receipt of [rejected, written]) {
    expect(
      await reasonOf({
        receipts: [{ ...receipt, sharedTextRuleEpoch: 0 }],
        batches: [{ ...exhausted, sharedTextRuleEpoch: 1 }],
      }),
    ).toEqual([[VERSION, "adapter-exception"]]);
  }
  expect(
    await reasonOf({
      receipts: [{ ...rejected, sharedTextRuleEpoch: 1 }],
      batches: [{ ...exhausted, sharedTextRuleEpoch: 0 }],
    }),
  ).toEqual([[VERSION, "no-document"]]);
});

test("nothing is answered for another payload, a dry run or a batch that is over", async () => {
  expect(
    await reasonOf({
      receipts: [{ ...rejected, sourceRawS3Key: EARLIER_RAW_KEY }],
      batches: [{ ...exhausted, sourceRawS3Key: EARLIER_RAW_KEY }],
    }),
  ).toEqual([]);
  expect(
    await reasonOf({
      row: { sourceRawS3Key: null },
      receipts: [{ ...rejected, sourceRawS3Key: null }],
    }),
  ).toEqual([]);
  expect(
    await reasonOf({
      batches: [
        {
          ...exhausted,
          id: `${createSafeId<"caseLawDecision">()}${BACKGROUND_REPLAY_PREVIEW_SUFFIX}`,
        },
        { ...exhausted, supersededAt: new Date("2026-12-15T00:00:00Z") },
        { status: "completed", outcome: REPLAY_ROW_OUTCOME.APPLIED },
        // Any outcome but a hold is not a reason of its own.
        {
          status: "blocked",
          outcome: REPLAY_ROW_OUTCOME.REJECTED,
          blocked: 1,
        },
      ],
    }),
  ).toEqual([]);
  expect(await reasonOf({})).toEqual([]);
});

test("only the named EU decisions that are neither redacted nor retired are answered", async () => {
  const named = await addDecision({ receipts: [rejected] });
  await addDecision({ receipts: [rejected] });
  const czech = await addDecision({
    row: { country: "CZE" },
    receipts: [rejected],
  });
  const redacted = await addDecision({
    row: { redactedAt: new Date("2026-12-15T00:00:00Z") },
    receipts: [rejected],
  });
  const retired = await addDecision({ receipts: [rejected] });
  expect(await readAs("stella_ingestion", [retired])).toHaveLength(1);
  await db.insert(caseLawDecisionAliases).values({
    retiredDecisionId: retired,
    canonicalDecisionId: named,
    pairKind: CASE_LAW_DECISION_ALIAS_PAIR_KIND.republished,
  });
  expect(
    await db
      .select({ retiredAt: caseLawDecisions.retiredAt })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.id, retired)),
  ).toEqual([{ retiredAt: expect.any(Date) }]);
  expect(
    await readAs("stella_ingestion", [named, named, czech, redacted, retired]),
  ).toEqual([
    { decision_id: named, parser_version: VERSION, reason: "no-document" },
  ]);
  expect(await readAs("stella_ingestion", [])).toEqual([]);
});

test("listing-only EU decisions are excluded even with a failure batch", async () => {
  const reservedFailure = {
    status: "reserved",
    failureCode: "adapter-exception",
    outcome: REPLAY_ROW_OUTCOME.RETRYABLE,
    retryAt: new Date("2026-12-16T00:00:00Z"),
  } as const satisfies Batch;
  const published = await addDecision({ batches: [reservedFailure] });
  const listingOnly = await addDecision({
    row: { metadata: { _stellaPartialObservation: { isListingOnly: true } } },
    batches: [reservedFailure],
  });
  expect(await readAs("stella_ingestion", [published, listingOnly])).toEqual([
    {
      decision_id: published,
      parser_version: VERSION,
      reason: "adapter-exception",
    },
  ]);
});

const refusedList = {
  cause: {
    code: "P0001",
    message: "Replay reasons are read for at most 1000 decisions",
  },
};

test("a thousand decisions are read at once, and one more is refused", async () => {
  const ids = Array.from({ length: 1001 }, () =>
    createSafeId<"caseLawDecision">(),
  );
  expect(await readAs("stella_ingestion", ids.slice(1))).toEqual([]);
  expect(await rejectionOf(readAs("stella_ingestion", ids))).toMatchObject(
    refusedList,
  );
});

test("a missing list is refused, never read as an empty one", async () => {
  expect(
    await rejectionOf(
      db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL ROLE stella_ingestion`);
        await tx.execute(
          sql`SELECT * FROM public.case_law_eu_replay_reasons(NULL::uuid[])`,
        );
      }),
    ),
  ).toMatchObject(refusedList);
});

test.each(["stella", "stella_public_law_reader"])(
  "%s may not read the reasons",
  async (role) => {
    const id = await addDecision({ receipts: [rejected] });
    expect(await rejectionOf(readAs(role, [id]))).toMatchObject({
      cause: {
        code: "42501",
        message: "permission denied for function case_law_eu_replay_reasons",
      },
    });
  },
);

test.each(["case_law_replay_blocked", "case_law_replay_batches"])(
  "the ingestion role still may not read %s itself",
  async (table) => {
    expect(
      await rejectionOf(
        db.transaction(async (tx) => {
          await tx.execute(sql`SET LOCAL ROLE stella_ingestion`);
          await tx.execute(sql`SELECT 1 FROM ${sql.identifier(table)}`);
        }),
      ),
    ).toMatchObject({
      cause: { message: `permission denied for table ${table}` },
    });
  },
);
