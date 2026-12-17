import { panic } from "better-result";

import type {
  GatedTestClientScope,
  GatedTestDb,
} from "@/api/tests/gated-test-database";

import {
  type CorpusReadBudgetSeed,
  seedCorpusReadBudgets,
} from "./corpus-seed";
import { createQueryPerfDeadline, type QueryPerfDeadline } from "./deadline";
import {
  dropRetainedQueryPerfFixture,
  type TimedQueryPerfFixture,
  withQueryPerfFixture,
  withTimedQueryPerfFixture,
} from "./fixture";
import { migratedTemplateOf, queryPerfDatabaseName } from "./profiles";

/** The kept seeded corpus of the checkout `databaseUrl` belongs to. */
const seededCorpusName = (databaseUrl: string) =>
  `${queryPerfDatabaseName("corpus", migratedTemplateOf(databaseUrl))}_seeded`;

let seeded:
  { databaseUrl: string; seed: Promise<CorpusReadBudgetSeed> } | undefined;

/**
 * The shared seed's hang guard. It is no test's budget: the seed writes about
 * a million rows (74 to 136 seconds on a loaded runner), and a seed that has
 * not finished in this time has stopped, which the fixture reports with its
 * activity and lock diagnostics.
 */
export const CORPUS_SEED_HANG_GUARD_MS = 400_000;

type SeededCorpusOptions<T> = {
  databaseUrl: string;
  /** The test's own budget, for the clone and its work; the seed is not part of it. */
  timeoutMs: number;
  run: (fixture: {
    db: GatedTestDb;
    deadline: QueryPerfDeadline;
    openClient: GatedTestClientScope["openClient"];
    seed: CorpusReadBudgetSeed;
  }) => Promise<T>;
};

/**
 * Seeds the corpus once per run into a kept database, under its own hang
 * guard. A suite calls this from `beforeAll`, so no test's deadline or timeout
 * pays for the seed, whichever test runs first.
 */
export const seedCorpus = async (databaseUrl: string) => {
  if (seeded) {
    return panic("A corpus is already retained");
  }
  seeded = {
    databaseUrl,
    seed: withQueryPerfFixture({
      databaseUrl,
      profileId: "corpus",
      timeoutMs: CORPUS_SEED_HANG_GUARD_MS,
      retainAs: seededCorpusName(databaseUrl),
      run: async (db, phases, openClient) =>
        await phases.run(
          "seed",
          async () => await seedCorpusReadBudgets(db, openClient),
        ),
    }),
  };
  return await seeded.seed;
};

/** The seed this run retained for `databaseUrl`; every measurement clones it. */
const retainedSeed = async (databaseUrl: string) => {
  if (!seeded || seeded.databaseUrl !== databaseUrl) {
    return panic("The retained corpus is unavailable for this measurement");
  }
  return await seeded.seed;
};

/**
 * A fresh clone of the seeded corpus. Each test measures its own copy of it,
 * so a test pays for its own measurements rather than for every phase another
 * test's measurements add. Its deadline starts once the seed is there.
 */
export const withSeededCorpus = async <T>({
  databaseUrl,
  timeoutMs,
  run,
}: SeededCorpusOptions<T>) => {
  const seed = await retainedSeed(databaseUrl);
  const deadline = createQueryPerfDeadline({ profileId: "corpus", timeoutMs });
  return await withQueryPerfFixture({
    databaseUrl,
    profileId: "corpus",
    deadline,
    template: seededCorpusName(databaseUrl),
    run: async (db, phases, openClient) =>
      await run({ db, deadline: phases, openClient, seed }),
  });
};

/** The database a scheduled job's clone copies. */
export type ScheduledJobTemplate = "seeded-corpus" | "migrated";

/**
 * A fresh clone for one scheduled job, which measures both its sizes in it in
 * a fixed order. A job's numbers then depend on that job alone: adding or
 * reordering another job changes none of them. A job that seeds every row it
 * reads copies the migrated template, a tenth of the seeded corpus's size.
 */
export const withScheduledJobClone = async <T>({
  databaseUrl,
  deadline,
  template,
  run,
}: {
  databaseUrl: string;
  /** The test's one budget, spanning every job's clone. */
  deadline: QueryPerfDeadline;
  template: ScheduledJobTemplate;
  run: (fixture: TimedQueryPerfFixture) => Promise<T>;
}) => {
  switch (template) {
    case "seeded-corpus": {
      await retainedSeed(databaseUrl);
      return await withTimedQueryPerfFixture({
        databaseUrl,
        profileId: "corpus",
        deadline,
        template: seededCorpusName(databaseUrl),
        run,
      });
    }
    case "migrated":
      return await withTimedQueryPerfFixture({
        databaseUrl,
        profileId: "scheduled_job",
        deadline,
        run,
      });
    default:
      template satisfies never;
      return panic("Unknown scheduled job template", template);
  }
};

/** Drops the seeded corpus once its tests have run; a no-op when none seeded it. */
export const dropSeededCorpus = async () => {
  if (seeded === undefined) {
    return;
  }
  const { databaseUrl } = seeded;
  seeded = undefined;
  await dropRetainedQueryPerfFixture({
    databaseUrl,
    name: seededCorpusName(databaseUrl),
    profileId: "corpus",
  });
};
