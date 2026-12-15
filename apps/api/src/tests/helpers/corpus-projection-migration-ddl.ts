const DRIZZLE_DIR = new URL("../../../drizzle/", import.meta.url);

/**
 * Projection migrations whose functions and triggers the test database build
 * installs already (`pglite-test-db.ts`); replaying them would create them
 * twice.
 */
const INSTALLED_BY_TEST_DATABASE_BUILD = [
  "projection_revision",
  "projection_delete_tasks",
  "projection_state_insert_order",
] as const;

/**
 * Functions and triggers of other projection migrations that the test
 * database build installs already (`installPgliteCorpusProjectionWorkGuard`,
 * `installPgliteCorpusProjectionIntentRetention`).
 */
const OBJECTS_INSTALLED_BY_TEST_DATABASE_BUILD = [
  '"guard_corpus_index_projection_work_state"',
  '"corpus_index_projection_states_work_guard"',
  '"bump_corpus_projection_revision_from_old"',
  '"prune_cancelled_corpus_index_projection_intents"',
  '"corpus_index_projection_intents_update_guard"',
] as const;

/**
 * Functions the test database build creates at their latest definition
 * (`installPgliteCorpusProjectionIntentUpdateGuard`). A replay still runs
 * every definition in migration order, as a replacement, so a suite that
 * replays only older migrations runs against the older body it asked for.
 */
const FUNCTIONS_REPLACED_ON_REPLAY = [
  "corpus_index_projection_intent_transition_allowed",
  "corpus_index_projection_queued_copy_is_kept",
  "guard_corpus_index_projection_intent_update",
] as const;

const asReplacement = (ddl: string): string => {
  let statement = ddl;
  for (const name of FUNCTIONS_REPLACED_ON_REPLAY) {
    statement = statement.replace(
      `CREATE FUNCTION "${name}"`,
      () => `CREATE OR REPLACE FUNCTION "${name}"`,
    );
  }
  return statement;
};

/**
 * One projection migration statement as a suite that replays migrations on
 * a built test database must run it: undefined for an object the build
 * already installed, a replacement for a function the build created.
 */
export const replayableProjectionDdl = (ddl: string): string | undefined =>
  OBJECTS_INSTALLED_BY_TEST_DATABASE_BUILD.some((installed) =>
    ddl.includes(installed),
  )
    ? undefined
    : asReplacement(ddl);

type CorpusProjectionMigrationDdlOptions = {
  /** Only migrations whose directory sorts before this one. */
  before?: string;
};

/**
 * The projection guards and triggers the corpus projection migrations define,
 * in migration order, for a test database built by schema push, which
 * creates tables but no functions or triggers.
 */
export const corpusProjectionMigrationDdl = async ({
  before,
}: CorpusProjectionMigrationDdlOptions = {}): Promise<string[]> => {
  const migrations = [
    ...new Bun.Glob("*corpus*projection*/migration.sql").scanSync(
      Bun.fileURLToPath(DRIZZLE_DIR),
    ),
  ]
    .filter(
      (migration) =>
        !INSTALLED_BY_TEST_DATABASE_BUILD.some((installed) =>
          migration.includes(installed),
        ),
    )
    .filter((migration) => before === undefined || migration < before)
    .toSorted();
  const texts = await Promise.all(
    migrations.map(
      async (migration) =>
        await Bun.file(new URL(migration, DRIZZLE_DIR)).text(),
    ),
  );
  return texts.flatMap((text) =>
    text
      .split("--> statement-breakpoint")
      .map((statement) => statement.trim())
      .filter(
        (ddl) =>
          /(?:^|\n)\s*CREATE (?:OR REPLACE )?FUNCTION\b/u.test(ddl) ||
          /(?:^|\n)\s*CREATE TRIGGER\b/u.test(ddl),
      )
      .flatMap((ddl) => replayableProjectionDdl(ddl) ?? []),
  );
};
