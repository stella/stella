import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { inArray, sql } from "drizzle-orm";
import * as v from "valibot";

import { createTestClock } from "@stll/test-kit";

import { caseLawSources } from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { executedRows } from "@/api/lib/db/executed-rows";
import type { CorpusSourceDescriptor } from "@/api/lib/legal-search/corpus-source";
import {
  caseLawRedistributionUnlistedInvariant,
  caseLawRedistributionWithheldListedInvariant,
  type RedistributionInvariantDb,
  SOURCE_WITHHELD_INDEX,
} from "@/api/lib/observability/data-invariants/case-law-redistribution";
import { mirrorSourceRedistributionStep } from "@/api/lib/scheduler/tasks/case-law-source-redistribution-mirror";
import {
  type GatedTestDb,
  withGatedTestClients,
} from "@/api/tests/gated-test-database";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";

const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";
const INVARIANT_TEST_TIMEOUT_MS = 240_000;
const clock = createTestClock();

const descriptorFor = (
  allowsRedistribution: boolean,
): CorpusSourceDescriptor => ({
  license: allowsRedistribution ? "public-domain" : "restricted",
  attribution: null,
  allowsRedistribution,
  allowsDerivedAi: false,
});

const databaseUrl = () =>
  process.env["DATABASE_URL"] ??
  panic("The redistribution invariant proof requires DATABASE_URL");

/**
 * Committed sources of the test's own, removed with their decisions at the
 * end: the mirror and the writer read other transactions' commits.
 */
const withSources = async (
  policies: readonly boolean[],
  work: (
    db: GatedTestDb,
    sources: SafeId<"caseLawSource">[],
    openClient: () => GatedTestDb,
  ) => Promise<void>,
) => {
  await withGatedTestClients(databaseUrl(), async ({ openClient }) => {
    const { db } = openClient({ max: 1 });
    const sources = policies.map(() => createSafeId<"caseLawSource">());
    await db.insert(caseLawSources).values(
      sources.map((id, index) =>
        caseLawSourceRow({
          id,
          adapterKey: `redistribution-invariant-${String(index)}`,
          name: `Redistribution invariant ${id}`,
          descriptor: descriptorFor(policies[index] ?? true),
        }),
      ),
    );
    try {
      await work(db, sources, () => openClient({ max: 1 }).db);
    } finally {
      await db
        .delete(caseLawSources)
        .where(inArray(caseLawSources.id, sources));
    }
  });
};

const insertDecisions = async (
  db: Pick<GatedTestDb, "execute">,
  sourceId: SafeId<"caseLawSource">,
  count: number,
) => {
  await db.execute(sql`
    INSERT INTO case_law_decisions
      (id, source_id, case_number, country, court, language, decision_date)
    SELECT gen_random_uuid(), ${sourceId}::uuid,
      '41 Cdo ' || i::text || '/2024', 'CZE', 'Nejvyšší soud', 'cs',
      DATE '2024-03-01' + i
    FROM generate_series(1, ${count}::integer) AS i
  `);
};

const setPolicy = async (
  db: GatedTestDb,
  sourceId: SafeId<"caseLawSource">,
  allowsRedistribution: boolean,
) => {
  await db.execute(sql`
    UPDATE case_law_sources
    SET descriptor = ${JSON.stringify(descriptorFor(allowsRedistribution))}::text::jsonb
    WHERE id = ${sourceId}::uuid
  `);
};

/** One governed step, in a transaction of its own, as the task runs it. */
const step = async (db: GatedTestDb, cursor: string | null) =>
  await db.transaction(async (tx) => {
    const next = await mirrorSourceRedistributionStep(tx, cursor, 50);
    return {
      cursor: next.walk === null ? null : JSON.stringify(next.walk),
      phase: next.phase,
    };
  });

/** Steps the mirror until no source owes a walk. */
const mirrorUntilIdle = async (db: GatedTestDb) => {
  let cursor: string | null = null;
  for (let attempt = 0; attempt < 400; attempt += 1) {
    // db-await-in-loop: the mirror's steps are sequential by design.
    const next = await step(db, cursor);
    if (next.phase === "idle") {
      return;
    }
    cursor = next.cursor;
  }
  panic("The mirror did not settle within 400 steps");
};

const isSettled = async (db: GatedTestDb, sourceId: SafeId<"caseLawSource">) =>
  v.parse(
    v.object({ settled: v.boolean() }),
    executedRows(
      await db.execute(sql`
        SELECT redistribution_mirrored_epoch = redistribution_epoch AS settled
        FROM case_law_sources WHERE id = ${sourceId}::uuid
      `),
    ).at(0),
  ).settled;

const INVARIANTS = {
  unlisted: caseLawRedistributionUnlistedInvariant,
  withheldListed: caseLawRedistributionWithheldListedInvariant,
} as const;

/** One transaction per check, as the scheduler task gives each. */
const transactional =
  (db: GatedTestDb): RedistributionInvariantDb =>
  async (read) =>
    await db.transaction(async (tx) => await read(tx));

class RolledBackError<T> extends Error {
  override name = "RolledBackError";
  readonly value: T;
  constructor(value: T) {
    super("rolled back on purpose");
    this.value = value;
  }
}

type GatedTx = Parameters<Parameters<GatedTestDb["transaction"]>[0]>[0];

/** Run `work` in a transaction that is always rolled back; return its value. */
const rolledBack = async <T>(
  db: GatedTestDb,
  work: (tx: GatedTx) => Promise<T>,
): Promise<T> => {
  const outcome = await db
    .transaction(async (tx) => {
      throw new RolledBackError(await work(tx));
    })
    .catch((error: unknown) => {
      if (error instanceof RolledBackError) {
        // SAFETY: only `rolledBack` throws RolledBackError, with this call's value.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the sentinel carries this call's T
        return error as RolledBackError<T>;
      }
      throw error;
    });
  return outcome.value;
};

const checkContext = () => ({
  now: new Date(clock.now()),
  signal: new AbortController().signal,
});

/** An invariant's findings for these sources only: the database is shared. */
const findingsFor = async (
  db: GatedTestDb,
  which: keyof typeof INVARIANTS,
  sources: readonly SafeId<"caseLawSource">[],
) => {
  const verdict = await INVARIANTS[which]({ db: transactional(db) }).check(
    checkContext(),
  );
  if (verdict.status === "skipped") {
    return panic("The redistribution invariant skipped a ready database");
  }
  const mine = new Set<string>(sources);
  return verdict.status === "held"
    ? []
    : verdict.findings
        .filter(({ target }) => mine.has(target))
        .map(({ target, reason, observed }) => ({ target, reason, observed }));
};

describe.skipIf(!enabled)("the redistribution mirror invariant", () => {
  test(
    "holds for settled sources whose decisions mirror their policy",
    async () => {
      await withSources([true, false], async (db, [open, withheld]) => {
        const allowedSource = open ?? panic("source");
        const withheldSource = withheld ?? panic("source");
        await insertDecisions(db, allowedSource, 3);
        await insertDecisions(db, withheldSource, 2);
        await mirrorUntilIdle(db);
        expect(await isSettled(db, allowedSource)).toBe(true);
        expect(await isSettled(db, withheldSource)).toBe(true);
        for (const which of ["unlisted", "withheldListed"] as const) {
          // db-await-in-loop: two invariants, each judged on its own.
          expect(
            await findingsFor(db, which, [allowedSource, withheldSource]),
          ).toEqual([]);
        }
      });
    },
    INVARIANT_TEST_TIMEOUT_MS, // timeout: the mirror walks committed rows on the shared test database.
  );

  test(
    "counts the decisions a REPEATABLE READ writer left withheld behind a grant",
    async () => {
      await withSources([false], async (db, [only], openClient) => {
        const sourceId = only ?? panic("source");
        await mirrorUntilIdle(db);
        const writer = openClient();
        const snapshotTaken = Promise.withResolvers<undefined>();
        const grantSettled = Promise.withResolvers<undefined>();
        const writing = writer.transaction(
          async (tx) => {
            // The snapshot is taken here, before the grant: the decision
            // trigger reads the policy through it later.
            await tx.execute(
              sql`SELECT count(*) FROM case_law_sources WHERE id = ${sourceId}::uuid`,
            );
            snapshotTaken.resolve(undefined);
            await grantSettled.promise;
            await insertDecisions(tx, sourceId, 1);
          },
          { isolationLevel: "repeatable read" },
        );
        try {
          await Promise.race([snapshotTaken.promise, writing]);
          await setPolicy(db, sourceId, true);
          // The writer holds no lock on the decisions yet, so the walk does
          // not wait for it and settles the grant.
          await mirrorUntilIdle(db);
          expect(await isSettled(db, sourceId)).toBe(true);
        } finally {
          grantSettled.resolve(undefined);
          await writing;
        }
        expect(await findingsFor(db, "unlisted", [sourceId])).toEqual([
          { target: sourceId, reason: "unlisted-after-grant", observed: 1 },
        ]);
      });
    },
    INVARIANT_TEST_TIMEOUT_MS, // timeout: two clients interleave a grant, a mirror walk and a write.
  );

  test(
    "judges a source only once settled, and counts a revoke settled by hand",
    async () => {
      await withSources([true], async (db, [only]) => {
        const sourceId = only ?? panic("source");
        await insertDecisions(db, sourceId, 3);
        await mirrorUntilIdle(db);
        await setPolicy(db, sourceId, false);
        // Owed a walk: in progress, not judged.
        expect(await isSettled(db, sourceId)).toBe(false);
        expect(await findingsFor(db, "withheldListed", [sourceId])).toEqual([]);
        // An epoch recorded without the walk: the decisions keep `allowed`.
        await db.execute(sql`
          UPDATE case_law_sources
          SET redistribution_mirrored_epoch = redistribution_epoch
          WHERE id = ${sourceId}::uuid
        `);
        expect(await isSettled(db, sourceId)).toBe(true);
        expect(await findingsFor(db, "withheldListed", [sourceId])).toEqual([
          {
            target: sourceId,
            reason: "listed-for-withheld-source",
            observed: 3,
          },
        ]);
        // Readers still join the source's own policy: a warning.
        expect(
          caseLawRedistributionWithheldListedInvariant({
            db: transactional(db),
          }).severity,
        ).toBe("warning");
        expect(
          caseLawRedistributionUnlistedInvariant({ db: transactional(db) })
            .severity,
        ).toBe("critical");
      });
    },
    INVARIANT_TEST_TIMEOUT_MS, // timeout: the mirror walks committed rows on the shared test database.
  );

  test(
    "skips, not ready, while the withheld index is not built",
    async () => {
      await withGatedTestClients(databaseUrl(), async ({ openClient }) => {
        const { db } = openClient({ max: 1 });
        for (const invariant of Object.values(INVARIANTS)) {
          // db-await-in-loop: each invariant is read in its own rolled-back transaction.
          const verdict = await rolledBack(db, async (tx) => {
            await tx.execute(
              sql.raw(`DROP INDEX public.${SOURCE_WITHHELD_INDEX}`),
            );
            return await invariant({
              db: async (read) => await read(tx),
            }).check(checkContext());
          });
          expect(verdict).toEqual({ status: "skipped", reason: "not-ready" });
        }
      });
    },
    INVARIANT_TEST_TIMEOUT_MS, // timeout: each case drops and restores an index on the shared test database.
  );

  test(
    "stops at its statement timeout instead of waiting on a held table",
    async () => {
      await withGatedTestClients(databaseUrl(), async ({ openClient }) => {
        const { db } = openClient({ max: 1 });
        const holder = openClient({ max: 1 }).db;
        const locked = Promise.withResolvers<undefined>();
        const release = Promise.withResolvers<undefined>();
        const holding = holder.transaction(async (tx) => {
          await tx.execute(
            sql`LOCK TABLE case_law_sources IN ACCESS EXCLUSIVE MODE`,
          );
          locked.resolve(undefined);
          await release.promise;
        });
        try {
          await Promise.race([locked.promise, holding]);
          const [settled] = await Promise.allSettled([
            caseLawRedistributionUnlistedInvariant({
              db: transactional(db),
              statementTimeoutMs: 300,
            }).check(checkContext()),
          ]);
          expect(settled.status).toBe("rejected");
          const reason: unknown =
            settled.status === "rejected" ? settled.reason : undefined;
          const cause = reason instanceof Error ? reason.cause : undefined;
          expect(`${String(reason)} ${String(cause)}`).toContain(
            "statement timeout",
          );
        } finally {
          release.resolve(undefined);
          await holding;
        }
      });
    },
    INVARIANT_TEST_TIMEOUT_MS, // timeout: a second client holds a table lock until the check gives up.
  );
});
