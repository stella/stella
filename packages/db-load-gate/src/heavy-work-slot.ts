import { panic, Result, TaggedError } from "better-result";

export class HeavyWorkSlotError extends TaggedError("HeavyWorkSlotError")<{
  message: string;
  cause: unknown;
}> {}

export type HeavyWorkSession = {
  /** A dedicated physical session, retained until close; never a pool query. */
  query: (
    statement: string,
    parameters: readonly number[],
  ) => Promise<readonly { acquired: boolean }[]>;
};

// Two-key advisory locks are database-local and separate from bigint locks.
const LOCK_NAMESPACE = 1_937_007_724;
const WORK_LOCK = 0;
const INTENT_KEYS = {
  index_repair: 1,
  index_build: 2,
  backfill_batch: 3,
  operator_job: 4,
  refresh_read: 5,
} as const;
export type HeavyWorkKind = keyof typeof INTENT_KEYS;
/**
 * Lower ranks win at the next batch boundary. A refresh read is periodic work
 * whose readers hold its output to a freshness bound, so a backfill, which may
 * batch for hours, yields to it; index, repair and operator work still win.
 */
const PRIORITIES = {
  index_repair: 1,
  index_build: 2,
  operator_job: 3,
  refresh_read: 4,
  backfill_batch: 5,
} as const satisfies Record<HeavyWorkKind, number>;

const higherPriorityKeys = (kind: HeavyWorkKind) =>
  Object.entries(INTENT_KEYS).flatMap(([candidate, key]) => {
    const rank = Object.entries(PRIORITIES)
      .find(([name]) => name === candidate)
      ?.at(1);
    if (typeof rank !== "number") {
      panic("Heavy-work intent has no priority");
    }
    return rank < PRIORITIES[kind] ? [key] : [];
  });

const higherPriorityQuery = (kind: HeavyWorkKind) => {
  const keys = higherPriorityKeys(kind);
  return {
    statement: `SELECT NOT EXISTS (
      SELECT 1 FROM pg_locks AS intent
      WHERE intent.locktype = 'advisory' AND intent.granted
        AND (intent.mode = 'ShareLock' OR (intent.mode = 'ExclusiveLock' AND intent.objid = ${INTENT_KEYS.refresh_read}))
        AND intent.database = (SELECT oid FROM pg_database WHERE datname = current_database())
        AND intent.classid = $1::oid AND intent.objsubid = 2
        AND intent.pid <> pg_backend_pid()
        AND ${keys.length === 0 ? "FALSE" : `intent.objid IN (${keys.map((_, offset) => `$${offset + 2}::oid`).join(", ")})`}
        AND NOT (intent.objid = ${INTENT_KEYS.index_build} AND EXISTS (
          SELECT 1 FROM pg_locks AS operator_intent
          WHERE operator_intent.locktype = 'advisory' AND operator_intent.granted
            AND operator_intent.mode = 'ShareLock' AND operator_intent.database = intent.database
            AND operator_intent.classid = intent.classid AND operator_intent.objsubid = 2
            AND operator_intent.pid = intent.pid AND operator_intent.objid = ${INTENT_KEYS.operator_job}
        ))
    ) AS acquired`,
    parameters: [LOCK_NAMESPACE, ...keys],
  };
};

/**
 * Whether no session registered for higher-priority work holds the work lock
 * now. A registered intent alone does not count: index, repair and operator
 * sessions keep theirs for their whole life, hours for an index build, while
 * they hold the work lock only while they work.
 */
const higherPriorityWorkQuery = (kind: HeavyWorkKind) => {
  const keys = higherPriorityKeys(kind);
  return {
    statement: `SELECT NOT EXISTS (
      SELECT 1 FROM pg_locks AS work
      JOIN pg_locks AS intent ON intent.pid = work.pid
        AND intent.locktype = 'advisory' AND intent.granted AND intent.mode = 'ShareLock'
        AND intent.database = work.database AND intent.classid = work.classid
        AND intent.objsubid = 2
        AND ${keys.length === 0 ? "FALSE" : `intent.objid IN (${keys.map((_, offset) => `$${offset + 2}::oid`).join(", ")})`}
      WHERE work.locktype = 'advisory' AND work.granted AND work.mode = 'ExclusiveLock'
        AND work.database = (SELECT oid FROM pg_database WHERE datname = current_database())
        AND work.classid = $1::oid AND work.objsubid = 2 AND work.objid = ${WORK_LOCK}
        AND work.pid <> pg_backend_pid()
    ) AS acquired`,
    parameters: [LOCK_NAMESPACE, ...keys],
  };
};

const acquiredBy = async (
  session: HeavyWorkSession,
  statement: string,
  parameters: readonly number[],
) => {
  const row = (await session.query(statement, parameters)).at(0);
  if (row === undefined) {
    panic("Advisory lock query returned no result");
  }
  return row.acquired;
};

/** A transaction-scoped heavy-work key, released on commit or rollback. */
const tryTransactionKey = async (session: HeavyWorkSession, key: number) =>
  await acquiredBy(
    session,
    "SELECT pg_try_advisory_xact_lock($1::int, $2::int) AS acquired",
    [LOCK_NAMESPACE, key],
  );

/** The work and its slot end together on commit, rollback or backend death. */
export const tryAcquireBackfillTransactionSlot = async (
  session: HeavyWorkSession,
) => {
  const higher = higherPriorityQuery("backfill_batch");
  if (!(await acquiredBy(session, higher.statement, higher.parameters))) {
    return false;
  }
  if (!(await tryTransactionKey(session, WORK_LOCK))) {
    return false;
  }
  // A rejected batch commits only its hold checkpoint, releasing the xact lock.
  return await acquiredBy(session, higher.statement, higher.parameters);
};

type RefreshTransactionSlotOptions = {
  /** How long the batch in flight may take to end before this run is held. */
  waitMs: number;
  /** How often the work lock is tried again while that batch ends. */
  pollMs: number;
  sleep: (milliseconds: number) => Promise<void>;
  clock: () => number;
};

/**
 * The transaction slot for a refresh read. Its intent is registered for the
 * rest of the transaction first, so a backfill sees it when it next asks for
 * the slot (each batch, or each fence of a session holder) and yields; the
 * refresh then waits at most `waitMs` for the work lock. Work that does not
 * ask again within that wait holds this run, and the next run registers
 * again. While a session registered for index, repair or operator work holds
 * the work lock, the refresh does not wait at all; an intent such a session
 * merely keeps registered does not hold it. The intent is exclusive, so one
 * refresh registers at a time; another is held for its run. The work, its
 * intent and its slot end together on commit or rollback.
 */
export const tryAcquireRefreshTransactionSlot = async (
  session: HeavyWorkSession,
  { waitMs, pollMs, sleep, clock }: RefreshTransactionSlotOptions,
) => {
  if (!(Number.isFinite(waitMs) && waitMs >= 0 && pollMs > 0)) {
    panic("Refresh slot wait must be finite and its poll positive");
  }
  const higher = higherPriorityWorkQuery("refresh_read");
  if (!(await tryTransactionKey(session, INTENT_KEYS.refresh_read))) {
    return false;
  }
  const deadline = clock() + waitMs;
  // A clock that does not advance still ends the wait after its polls.
  const maxPolls = Math.ceil(waitMs / pollMs);
  let polls = 0;
  const attempt = async (): Promise<boolean> => {
    if (!(await acquiredBy(session, higher.statement, higher.parameters))) {
      return false;
    }
    if (await tryTransactionKey(session, WORK_LOCK)) {
      return true;
    }
    if (polls >= maxPolls || clock() + pollMs > deadline) {
      return false;
    }
    polls += 1;
    await sleep(pollMs);
    // A sleep that overran the wait admits nothing late.
    if (clock() > deadline) {
      return false;
    }
    return await attempt();
  };
  return await attempt();
};

/** Refresh reads take only the transaction slot, never a session's. */
type SessionHeavyWorkKind = Exclude<HeavyWorkKind, "refresh_read">;
type HeavyWorkSlotOptions = {
  session: HeavyWorkSession;
  kind: SessionHeavyWorkKind;
};

/**
 * Shared intent locks survive unsuccessful attempts, but disappear on session
 * death. Under the exclusive work lock, a snapshot of higher-priority intents
 * establish the batch boundary at which lower-priority work must yield. A
 * holder that asks again while it holds the work lock is asked the same
 * question: outranked, it releases the work lock and is refused, so holding
 * across batches never keeps higher-priority work or a refresh out.
 * Calls on one handle must be sequential. No operation waits for a lock.
 */
export const createHeavyWorkSlot = ({
  session,
  kind,
}: HeavyWorkSlotOptions) => {
  const higher = higherPriorityQuery(kind);
  // Until all pre-operator processes have drained, key 2 makes operators visible
  // to their objid < 3 probes. Register key 4 first so peers identify the alias.
  const intentKeys =
    kind === "operator_job"
      ? [INTENT_KEYS.operator_job, INTENT_KEYS.index_build]
      : [INTENT_KEYS[kind]];
  const registeredKeys: number[] = [];
  let held = false;
  let closed = false;
  const query = async (statement: string, parameters: readonly number[]) => {
    const row = (await session.query(statement, parameters)).at(0);
    if (row === undefined) {
      panic("Advisory lock query returned no result");
    }
    return row.acquired;
  };
  const release = async () => {
    if (!held) {
      return;
    }
    if (
      !(await query("SELECT pg_advisory_unlock($1::int, $2::int) AS acquired", [
        LOCK_NAMESPACE,
        WORK_LOCK,
      ]))
    ) {
      panic("Heavy-work slot ownership was lost");
    }
    held = false;
  };
  const acquire = async () => {
    if (closed) {
      panic("Cannot acquire a closed heavy-work slot");
    }
    if (held) {
      if (!(await query(higher.statement, higher.parameters))) {
        await release();
        return false;
      }
      return true;
    }
    for (const key of intentKeys) {
      if (registeredKeys.includes(key)) {
        continue;
      }
      if (
        !(await query(
          "SELECT pg_try_advisory_lock_shared($1::int, $2::int) AS acquired",
          [LOCK_NAMESPACE, key],
        ))
      ) {
        return false;
      }
      registeredKeys.push(key);
    }
    // Registered higher priorities must not compete with transient low-priority
    // attempts for the work lock, even while a rejected batch records its hold.
    if (!(await query(higher.statement, higher.parameters))) {
      return false;
    }
    held = await query(
      "SELECT pg_try_advisory_lock($1::int, $2::int) AS acquired",
      [LOCK_NAMESPACE, WORK_LOCK],
    );
    if (!held) {
      return false;
    }
    // Recheck under the work lock so newly registered higher priorities win.
    if (!(await query(higher.statement, higher.parameters))) {
      await release();
      return false;
    }
    return true;
  };
  const tryAcquire = async () => {
    const acquisition = await Result.tryPromise({
      try: acquire,
      catch: (cause) =>
        new HeavyWorkSlotError({
          message: "Heavy-work slot acquisition failed",
          cause,
        }),
    });
    if (acquisition.isErr()) {
      await release();
    }
    return acquisition;
  };
  const close = async () => {
    if (closed) {
      return;
    }
    await release();
    // Remove aliases before their identifying key, including after partial registration.
    while (registeredKeys.length > 0) {
      const key = registeredKeys.at(-1);
      if (key === undefined) {
        panic("Heavy-work intent registration was lost");
      }
      if (
        !(await query(
          "SELECT pg_advisory_unlock_shared($1::int, $2::int) AS acquired",
          [LOCK_NAMESPACE, key],
        ))
      ) {
        panic("Heavy-work intent ownership was lost");
      }
      registeredKeys.pop();
    }
    closed = true;
  };
  return { tryAcquire, release, close };
};
