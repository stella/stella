import { sql } from "drizzle-orm";

import { rlsDb, rootDb } from "@/api/db/root";
/**
 * The legal-atlas-runner's single sanctioned database surface.
 *
 * The runner daemons are long-lived: an un-timed-out DB await on a
 * pooled connection the server reaped silently hangs forever, wedging
 * the whole worker until external supervision restarts it. Every DB
 * operation here is wrapped in `withTimeout`, so a dead connection rejects
 * and the adapter loop retries instead.
 *
 * `no-restricted-imports` (oxlint.config.ts) bans the raw `@/api/db/root`
 * pools and `createIngestionDb` elsewhere in this package, so this is the
 * only way the daemons can reach the database — no caller can construct
 * an unbounded handle.
 */
import type { ScopedDb } from "@/api/db/safe-db";
import { caseLawSources } from "@/api/db/schema";
import { createIngestionDb } from "@/api/db/scoped";
import { withTimeout } from "@/api/lib/with-timeout";

import { LEGAL_ATLAS_RUNNER_ENV } from "./env";
import { ingestionStatementTimeoutMs } from "./statement-timeout";

const transactionTimeoutMs = LEGAL_ATLAS_RUNNER_ENV.dbTransactionTimeoutMs;
const backfillTransactionTimeoutMs =
  LEGAL_ATLAS_RUNNER_ENV.dbBackfillTransactionTimeoutMs;
const TRANSACTION_TIMEOUT_GRACE_MS = 30_000;
const rootQueryTimeoutMs = LEGAL_ATLAS_RUNNER_ENV.dbRootQueryTimeoutMs;
const statementTimeoutCapMs = LEGAL_ATLAS_RUNNER_ENV.dbStatementTimeoutMs;
type IngestionDbKind = "backfill" | "ingestion";
const INGESTION_DB_TIMEOUT_LABEL = {
  backfill: "backfill-db-transaction",
  ingestion: "ingestion-db-transaction",
} as const satisfies Record<IngestionDbKind, string>;

/**
 * Build a `stella_ingestion`-scoped transaction runner with a per-transaction
 * budget. Postgres owns the normal cancellation path through SET LOCAL
 * statement_timeout; the outer wall-clock grace only catches sockets that
 * never deliver that server-side failure — including a statement that
 * completed server-side but whose result a reaped connection never returns,
 * which otherwise leaves the transaction idle and the awaiting caller
 * suspended forever.
 */
const createBoundedIngestionDb = (
  kind: IngestionDbKind,
  timeoutMs: number,
): ScopedDb => {
  // The lane wait shares the transaction budget: a batch that cannot enter
  // the corpus schema lane within it fails here, at the same moment the
  // wall-clock guard below gives up, instead of entering late and running
  // its work after this caller has moved on.
  const rawIngestionDb = createIngestionDb(
    rlsDb,
    timeoutMs === 0 ? {} : { laneWaitMs: timeoutMs },
  );
  const statementTimeoutMs = ingestionStatementTimeoutMs(
    timeoutMs,
    statementTimeoutCapMs,
  );
  return async (fn) => {
    const operation = async () =>
      await rawIngestionDb(async (tx) => {
        if (statementTimeoutMs > 0) {
          await tx.execute(
            sql`SELECT set_config('statement_timeout', ${`${statementTimeoutMs}ms`}, true)`,
          );
        }

        return await fn(tx);
      });

    return await withTimeout(operation, {
      label: INGESTION_DB_TIMEOUT_LABEL[kind],
      timeoutMs: timeoutMs === 0 ? 0 : timeoutMs + TRANSACTION_TIMEOUT_GRACE_MS,
    });
  };
};

/** Transaction runner for adapter ingest cycles (long pipeline writes). */
export const ingestionDb: ScopedDb = createBoundedIngestionDb(
  "ingestion",
  transactionTimeoutMs,
);

/**
 * Transaction runner for the index-maintenance backfill loops. Same bounded
 * mechanism as `ingestionDb`, but with its own tighter budget: a backfill
 * transaction is a batch select, an audit insert, or a single-document
 * projection upsert (the tsvector paths raise their statement_timeout to
 * CORPUS_BACKFILL_STATEMENT_TIMEOUT, which this budget must stay above), so
 * a wedged one rejects and retries on a backfill timescale instead of
 * holding its loop for the full ingest ceiling.
 */
export const backfillDb: ScopedDb = createBoundedIngestionDb(
  "backfill",
  backfillTransactionTimeoutMs,
);

type CaseLawSource = typeof caseLawSources.$inferSelect;

type NewCaseLawSource = {
  adapterKey: string;
  name: string;
  syncCursor: string | null;
};

/**
 * Look up a source by adapter key under `stella_ingestion` so NOINHERIT
 * runtime logins with `SET` access to `stella_ingestion` can read existing
 * source rows without direct grants on the root pool.
 */
export const findCaseLawSource = async (
  adapterKey: string,
): Promise<CaseLawSource | undefined> =>
  await ingestionDb(
    async (tx) =>
      await tx.query.caseLawSources.findFirst({ where: { adapterKey } }),
  );

/**
 * Seed a source row. The ingestion role cannot INSERT into
 * `case_law_sources` (it gets SELECT plus a narrow cursor UPDATE), so
 * this one-time create runs on the root pool.
 */
export const createCaseLawSource = async (
  input: NewCaseLawSource,
): Promise<CaseLawSource | undefined> =>
  await withTimeout(
    async () => {
      const created = (
        await rootDb
          .insert(caseLawSources)
          .values({ ...input, config: {} })
          .returning()
      ).at(0);
      return created;
    },
    { label: "case-law-source-create", timeoutMs: rootQueryTimeoutMs },
  );

const ROOT_DB_TIMEOUT_LABEL = {
  loginPosture: "case-law-login-posture",
} as const;

type RootDbTimeoutKind = keyof typeof ROOT_DB_TIMEOUT_LABEL;

/**
 * Execute a bounded read on the root pool so startup login-posture checks
 * share the sanctioned timeout wrapper without duplicating SQL.
 */
export const withRunnerRootDatabase = async <T>(
  kind: RootDbTimeoutKind,
  run: (database: Pick<typeof rootDb, "execute">) => Promise<T>,
): Promise<T> =>
  await withTimeout(async () => await run(rootDb), {
    label: ROOT_DB_TIMEOUT_LABEL[kind],
    timeoutMs: rootQueryTimeoutMs,
  });
