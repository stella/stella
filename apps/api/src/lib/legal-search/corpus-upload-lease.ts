/**
 * The clock of a corpus upload reservation. Every time its row holds is
 * written by the database's clock and compared by the same clock, so two
 * writers whose own clocks differ agree on who holds a reservation and when
 * cleanup is due. A worker never compares a stored time with its own clock: it
 * asks for what remains, or measures from before it wrote the lease.
 */
import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";

export const CORPUS_UPLOAD_INTENT_LEASE_MS = 5 * 60 * 1000;

/** The time a row is written at, for one that is due at once. */
export const corpusUploadNow = (): SQL => sql`clock_timestamp()`;

/** The end of a lease taken or renewed now. */
export const corpusUploadLeaseEnd = (): SQL =>
  sql`${corpusUploadNow()} + make_interval(secs => ${CORPUS_UPLOAD_INTENT_LEASE_MS / 1000})`;

/** What is left of a lease, in milliseconds; zero or less once it is over. */
export const corpusUploadLeaseRemainingMs = (leaseExpiresAt: PgColumn) =>
  sql<number>`ceil(extract(epoch FROM (${leaseExpiresAt} - ${corpusUploadNow()})) * 1000)`.mapWith(
    Number,
  );

/**
 * Whether a stored time has come. By the start of the statement, not the
 * moment each row is read: PostgreSQL searches an index only for a value that
 * stands for the whole statement.
 */
export const corpusUploadTimeHasCome = (at: PgColumn): SQL =>
  sql`${at} <= statement_timestamp()`;

/**
 * When a lease taken by a statement still to be sent is over at the earliest,
 * on this process's monotonic clock (`performance.now()`). The database starts
 * the lease later, so it never ends sooner than this.
 */
export const corpusUploadLeaseEndsMs = (): number =>
  performance.now() + CORPUS_UPLOAD_INTENT_LEASE_MS;
