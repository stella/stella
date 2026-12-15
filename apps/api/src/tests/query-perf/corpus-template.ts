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
  runQueryPerfProfile,
  type TimedQueryPerfFixture,
  withQueryPerfFixture,
  withTimedQueryPerfFixture,
} from "./fixture";
import { migratedTemplateOf, queryPerfDatabaseName } from "./profiles";

/** The kept seeded corpus of the checkout `databaseUrl` belongs to. */
const seededCorpusName = (databaseUrl: string) =>
  `${queryPerfDatabaseName("corpus", migratedTemplateOf(databaseUrl))}_seeded`;

let seeded:
  | {
      databaseUrl: string;
      seed: Promise<CorpusReadBudgetSeed>;
      status: "available" | "shared" | "consumed";
    }
  | undefined;

/**
 * The shared seed's hang guard. It is no test's budget: the seed writes about
 * a million rows (74 to 136 seconds on a loaded runner), and a seed that has
 * not finished in this time has stopped, which the fixture reports with its
 * activity and lock diagnostics.
 */
export const CORPUS_SEED_HANG_GUARD_MS = 400_000;

type SeededCorpusOptions<T> = {
  databaseUrl: string;
  mode?: "clone" | "consume";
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
    status: "available",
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

/** Claims the retained seed for one measurement; a consumer must be its only user. */
const claimSeed = async (
  databaseUrl: string,
  mode: NonNullable<SeededCorpusOptions<unknown>["mode"]>,
) => {
  if (
    !seeded ||
    seeded.databaseUrl !== databaseUrl ||
    seeded.status === "consumed" ||
    (mode === "consume" && seeded.status === "shared")
  ) {
    return panic("The retained corpus is unavailable for this measurement");
  }
  seeded.status = mode === "consume" ? "consumed" : "shared";
  return await seeded.seed;
};

/** Only a sole consumer may write to the seed. Teardown owns it in either mode. */
export const withSeededCorpus = async <T>({
  databaseUrl,
  timeoutMs,
  mode = "clone",
  run,
}: SeededCorpusOptions<T>) => {
  const seed = await claimSeed(databaseUrl, mode);
  const deadline = createQueryPerfDeadline({ profileId: "corpus", timeoutMs });
  const name = seededCorpusName(databaseUrl);
  const measure = async (
    db: GatedTestDb,
    phases: QueryPerfDeadline,
    openClient: GatedTestClientScope["openClient"],
  ) => await run({ db, deadline: phases, openClient, seed });
  const profile = {
    databaseUrl,
    profileId: "corpus",
    deadline,
    run: measure,
  } as const;
  return mode === "consume"
    ? await runQueryPerfProfile({ ...profile, fixtureName: name })
    : await withQueryPerfFixture({ ...profile, template: name });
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
      await claimSeed(databaseUrl, "clone");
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
