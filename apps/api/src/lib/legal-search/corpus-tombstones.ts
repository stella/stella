import { Result, TaggedError } from "better-result";
import { and, eq, inArray, isNull } from "drizzle-orm";

import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  CASE_LAW_CORPUS_TOMBSTONE_REASON,
  caseLawCorpusPackRefs,
  caseLawCorpusTombstones,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import type { CaseLawPublicReadTransaction } from "@/api/lib/case-law-public-read-db";
import {
  formatCorpusLocation,
  parseCorpusLocation,
} from "@/api/lib/legal-search/corpus-location";
import type { PackedCorpusLocation } from "@/api/lib/legal-search/corpus-location";
import {
  type AnswerTiming,
  answerTiming,
  CORPUS_TOMBSTONE_PRIME_MAX_AGE_MS,
  type CorpusTombstoneAnswer,
  type EpochClock,
  epochClock,
  heldAnswerMayBeReused,
  tombstoneAnswer,
} from "@/api/lib/legal-search/corpus-tombstone-answer";
import { askTombstonesAhead } from "@/api/lib/legal-search/payload-deadline";
import { logger } from "@/api/lib/observability/logger";

/**
 * Reader denial for erased payloads that live inside a shared pack.
 *
 * Erasing a standalone corpus object deletes it. A packed member cannot be
 * deleted on its own — the pack holds other decisions' payloads — so the
 * erasure records the member's address as a tombstone and every read consults
 * this table before it asks the store for the range. The bytes stop being
 * served at the moment of the erasure; reclaiming them is a later rewrite of
 * the pack, which is what the recorded pack key is for.
 *
 * Only an erasure writes here. A reservation whose upload never landed owns
 * no bytes a reader was ever told about, and denying its planned addresses
 * would deny the retry that re-derives them.
 *
 * Every reader here answers over a handle the caller passes. The one that
 * opens a connection of its own lives in `corpus-reads.ts`, so a module that
 * only reads bytes — or a script that runs on a login of its own — does not
 * reach the application's database by importing this one.
 */

type CorpusTombstoneReason =
  (typeof CASE_LAW_CORPUS_TOMBSTONE_REASON)[keyof typeof CASE_LAW_CORPUS_TOMBSTONE_REASON];

export const CORPUS_TOMBSTONE_REASON = CASE_LAW_CORPUS_TOMBSTONE_REASON;

/** Which of these locations a reader must refuse. */
export type CorpusTombstoneReader = {
  (locations: readonly string[]): Promise<CorpusTombstoneAnswer>;
  /**
   * Set where an answer may wait for the database load. A payload read asks
   * this before its deadline starts and reads with the reader it returns.
   */
  askAhead?: (
    locations: readonly string[],
    signal?: AbortSignal,
  ) => Promise<Result<CorpusTombstoneReader, CorpusTombstoneAnswerTooOldError>>;
};

/**
 * Any handle that can answer the denial query: the ingestion transaction that
 * writes one, or the public read transaction that serves a decision.
 */
type CorpusTombstoneQueryTransaction = Pick<
  Transaction | CaseLawPublicReadTransaction,
  "select"
>;

/** A standalone object cannot be tombstoned: erasing it deletes it. */
export const packedAddresses = (locations: readonly string[]): string[] =>
  locations.filter((value) => parseCorpusLocation(value).type === "packed");

/** The denial query itself, over whichever handle the caller holds. */
export const selectCorpusTombstones = async (
  tx: CorpusTombstoneQueryTransaction,
  packed: readonly string[],
  now: EpochClock = epochClock,
): Promise<CorpusTombstoneAnswer> => {
  const askedAtMs = now();
  const rows = await tx
    .select({ location: caseLawCorpusTombstones.location })
    .from(caseLawCorpusTombstones)
    .where(inArray(caseLawCorpusTombstones.location, packed));
  return tombstoneAnswer(
    rows.map(({ location }) => location),
    askedAtMs,
  );
};

/**
 * The denial question inside a transaction the caller already holds.
 *
 * A read that is already inside one asks there rather than opening a second
 * connection of its own, which for a decision read is two transactions per
 * decision.
 */
export const corpusTombstoneReaderForTx =
  (tx: CorpusTombstoneQueryTransaction): CorpusTombstoneReader =>
  async (locations) => {
    const packed = packedAddresses(locations);
    return packed.length === 0
      ? new Set()
      : await selectCorpusTombstones(tx, packed);
  };

/** Where a decision's document is stored, in the shape a corpus write records. */
type CorpusCopyAddresses = Readonly<
  Record<"textKey" | "sectionsKey" | "astKey", string>
>;

/** Whether readers serve every member of a decision's stored copy. */
type CorpusCopyService =
  { type: "served" } | { type: "refused"; refused: ReadonlySet<string> };

type CorpusCopyOrigin =
  | { type: "stored"; decisionId: SafeId<"caseLawDecision"> }
  | { type: "uploaded" };

/**
 * The question every write asks before it keeps a row's packed payload
 * pointers or gives the row new ones.
 *
 * A packed payload address belongs to one decision: the pack's key covers the
 * document each member belongs to (`packKeyForMembers`), so two decisions in
 * one pack never share an address, whatever their texts. Whoever refuses one
 * holds that decision's row lock, or has redacted the row already, which no
 * writer touches again. So under the same lock the answer stands until the
 * caller commits. Without it, the caller asks again before it
 * commits. Publisher originals are not payload and are not asked about here.
 */
export const readCorpusCopyServiceTx = async (
  tx: Transaction,
  { textKey, sectionsKey, astKey }: CorpusCopyAddresses,
  origin: CorpusCopyOrigin,
): Promise<CorpusCopyService> => {
  const packed = packedAddresses([textKey, sectionsKey, astKey]);
  if (packed.length === 0) {
    return { type: "served" };
  }
  // An upload acquires its references only when the row is published.
  // A stored member must still have one: retiring a pack also removes
  // its temporary tombstones, so their absence alone proves nothing.
  if (origin.type === "stored") {
    const rows = await tx
      .select({ location: caseLawCorpusPackRefs.location })
      .from(caseLawCorpusPackRefs)
      .leftJoin(
        caseLawCorpusTombstones,
        eq(caseLawCorpusTombstones.location, caseLawCorpusPackRefs.location),
      )
      .where(
        and(
          eq(caseLawCorpusPackRefs.decisionId, origin.decisionId),
          isNull(caseLawCorpusTombstones.location),
        ),
      );
    const served = new Set(rows.map(({ location }) => location));
    const refused = new Set(packed.filter((location) => !served.has(location)));
    return refused.size === 0
      ? { type: "served" }
      : { type: "refused", refused };
  }
  const refused = await selectCorpusTombstones(tx, packed);
  return refused.size === 0 ? { type: "served" } : { type: "refused", refused };
};

/**
 * One query for a whole hydration.
 *
 * A decision is read as several members, and each read would otherwise ask
 * the table for its own address. The caller that knows every address it is
 * about to read asks once and hands the answer to each read, for at most
 * {@link CORPUS_TOMBSTONE_PRIME_MAX_AGE_MS}.
 *
 * An address outside that set is asked about rather than assumed readable. A
 * read can be repointed while it runs — `readCorpusAtAuthoritativePointer`
 * rereads the row and follows a replacement pointer the hydration never saw —
 * and a miss that answered "not denied" would serve erased bytes. This is not
 * an impossible state, so it is a second query rather than a panic.
 *
 * The residual race, stated plainly: a read that begins before an erasure
 * commits and ends after it serves the same bytes a read that finished a
 * moment earlier would have served. Nothing closes that. The member's bytes
 * are physically in the pack until the pack is rewritten, so no fence around
 * the object-store range read would deny them, and holding a database lock
 * across that read would buy nothing while blocking the erasure. What is
 * bounded here is the separate, real problem: how long one answer is reused,
 * counted from the start of its query through every reader that hands it on.
 */
export const prefetchCorpusTombstones = async (
  locations: readonly string[],
  read: CorpusTombstoneReader,
  timing: AnswerTiming = answerTiming,
): Promise<CorpusTombstoneReader> => {
  const packed = [...new Set(packedAddresses(locations))];
  if (read.askAhead !== undefined) {
    return await askTombstonesAhead(read.askAhead, packed);
  }
  // A prime over no packed address has no question to ask, so it asks none:
  // a caller with nothing to read must not depend on the table being up.
  return primedCorpusTombstoneReader({
    locations: packed,
    denied:
      packed.length === 0
        ? tombstoneAnswer([], timing.now())
        : await askWithTime(read, packed, timing.now),
    read,
    timing,
  });
};

/** The reader's answer with the start of its query, or of this call. */
const askWithTime = async (
  read: CorpusTombstoneReader,
  packed: readonly string[],
  now: EpochClock,
) => {
  const calledAtMs = now();
  const denied = await read(packed);
  return tombstoneAnswer(denied, denied.askedAtMs ?? calledAtMs);
};

type PrimedAnswer = {
  locations: ReadonlySet<string>;
  denied: ReturnType<typeof tombstoneAnswer>;
};

const covers = (
  { locations }: PrimedAnswer,
  packed: readonly string[],
): boolean => packed.every((value) => locations.has(value));

type PrimedCorpusTombstoneOptions = {
  locations: readonly string[];
  /** The table's answer for `locations`, with the start of its query. */
  denied: ReturnType<typeof tombstoneAnswer>;
  read: CorpusTombstoneReader;
  timing?: AnswerTiming;
};

/**
 * {@link prefetchCorpusTombstones} for a caller that already asked, such as
 * an admission that reads the table beside the rows it admits.
 */
export const primedCorpusTombstoneReader = ({
  locations,
  denied: answered,
  read,
  timing = answerTiming,
}: PrimedCorpusTombstoneOptions): CorpusTombstoneReader => {
  const first: PrimedAnswer = {
    locations: new Set(packedAddresses(locations)),
    denied: answered,
  };
  if (read.askAhead !== undefined) {
    return waitingTombstoneReader({ read, first, timing });
  }
  const { now } = timing;
  const cache = { generation: 0, snapshot: first };
  return async (asked) => {
    const packed = packedAddresses(asked);
    if (packed.length === 0) {
      return new Set();
    }
    // A mixed read keeps the same answer across its lookup of unprimed keys.
    const { locations: primed, denied } = cache.snapshot;
    if (!heldAnswerMayBeReused(denied.askedAtMs, now())) {
      // Concurrent reads ask about different members. Only the latest request
      // may publish, and its time in flight counts toward the reuse window.
      cache.generation += 1;
      const { generation } = cache;
      const refreshed = await askWithTime(read, packed, now);
      if (cache.generation === generation) {
        cache.snapshot = { locations: new Set(packed), denied: refreshed };
      }
      return refreshed;
    }
    const unprimed = packed.filter((value) => !primed.has(value));
    if (unprimed.length === packed.length) {
      return await askWithTime(read, packed, now);
    }
    const withDenied = (
      late: ReadonlySet<string>,
      askedAtMs: number,
    ): CorpusTombstoneAnswer =>
      tombstoneAnswer(
        packed.filter((value) => denied.has(value) || late.has(value)),
        askedAtMs,
      );
    if (unprimed.length === 0) {
      return withDenied(new Set(), denied.askedAtMs);
    }
    const late = await askWithTime(read, unprimed, now);
    // Two queries, one answer: it is as old as the older one.
    const askedAtMs = Math.min(denied.askedAtMs, late.askedAtMs);
    if (heldAnswerMayBeReused(askedAtMs, now())) {
      return withDenied(late, askedAtMs);
    }
    // The held half got too old behind the slow lookup of the other.
    const again = await askWithTime(read, packed, now);
    return withDenied(again, again.askedAtMs);
  };
};

/**
 * Half of the reuse window: an answer handed to a payload read must still
 * stand when the read, whose deadline allows no question, comes to use it.
 */
const ASK_AHEAD_MAX_AGE_MS = CORPUS_TOMBSTONE_PRIME_MAX_AGE_MS / 2;
const ASK_AHEAD_ATTEMPTS = 3;
/**
 * Between two attempts, for a stall to pass. As long as the load brake keeps a
 * verdict (`VERDICT_FRESH_MS`), so the next attempt asks it for a new one.
 */
export const ASK_AHEAD_RETRY_MS = 5000;

/** Each denial query took longer than its answer may be used. */
class CorpusTombstoneAnswerTooOldError extends TaggedError(
  "CorpusTombstoneAnswerTooOldError",
)<{ message: string }> {}

type WaitingTombstoneReaderOptions = {
  read: CorpusTombstoneReader;
  /** What this reader may answer from; null for one that always asks. */
  first: PrimedAnswer | null;
  timing: AnswerTiming;
};

/**
 * A reader whose questions may wait for the database load. `askAhead` returns
 * the answer it holds, at the age it has, or asks again.
 */
const waitingTombstoneReader = ({
  read,
  first,
  timing,
}: WaitingTombstoneReaderOptions): CorpusTombstoneReader => {
  const { now, sleep } = timing;
  let held = first;
  const reader: CorpusTombstoneReader = async (locations) => {
    const packed = packedAddresses(locations);
    if (packed.length === 0) {
      return new Set();
    }
    if (
      held !== null &&
      covers(held, packed) &&
      heldAnswerMayBeReused(held.denied.askedAtMs, now())
    ) {
      const { denied } = held;
      return tombstoneAnswer(
        packed.filter((value) => denied.has(value)),
        denied.askedAtMs,
      );
    }
    return await askWithTime(read, packed, now);
  };
  const isFresh = ({ denied }: PrimedAnswer): boolean =>
    heldAnswerMayBeReused(denied.askedAtMs, now(), ASK_AHEAD_MAX_AGE_MS);
  reader.askAhead = async (locations, signal) => {
    const packed = packedAddresses(locations);
    if (packed.length === 0) {
      return Result.ok(waitingTombstoneReader({ read, first: held, timing }));
    }
    if (held !== null && covers(held, packed) && isFresh(held)) {
      return Result.ok(waitingTombstoneReader({ read, first: held, timing }));
    }
    // The whole page again, so its next member does not ask once more.
    const asked = [
      ...(held === null ? packed : held.locations.union(new Set(packed))),
    ];
    for (let attempt = 0; attempt < ASK_AHEAD_ATTEMPTS; attempt += 1) {
      if (attempt > 0) {
        await sleep(ASK_AHEAD_RETRY_MS, signal);
      }
      const next: PrimedAnswer = {
        locations: new Set(asked),
        denied: await askWithTime(read, asked, now),
      };
      if (isFresh(next)) {
        if (held !== null && held.denied.askedAtMs <= next.denied.askedAtMs) {
          held = next;
        }
        return Result.ok(waitingTombstoneReader({ read, first: next, timing }));
      }
    }
    return Result.err(
      new CorpusTombstoneAnswerTooOldError({
        message: `The query for refused corpus members took over ${String(ASK_AHEAD_MAX_AGE_MS)} ms ${String(ASK_AHEAD_ATTEMPTS)} times; no payload is read on an answer that old`,
      }),
    );
  };
  return reader;
};

/**
 * The denial question over a session whose transactions may wait for the
 * database load. Every reader over such a session is built here, so a payload
 * read knows to ask it before its deadline starts. The answer's age counts
 * from its query, inside the transaction: the wait before it is not in it.
 */
export const sessionTombstoneReader = (
  sessionDb: ScopedDb,
  timing: AnswerTiming = answerTiming,
): CorpusTombstoneReader =>
  waitingTombstoneReader({
    read: async (packed) =>
      await sessionDb(
        async (tx) => await selectCorpusTombstones(tx, packed, timing.now),
      ),
    first: null,
    timing,
  });

export type CorpusTombstoneEntry = {
  location: PackedCorpusLocation;
  decisionId: SafeId<"caseLawDecision">;
};

/**
 * Where an erasure records the members it could not delete. Required at every
 * delete call site rather than defaulted, so no path can erase a packed
 * payload without saying where the denial is written.
 */
export type CorpusTombstoneWriter = (
  entries: readonly CorpusTombstoneEntry[],
) => Promise<void>;

type CaseLawTombstoneWriterOptions = {
  scopedDb: ScopedDb;
  reason: CorpusTombstoneReason;
};

// Four bound parameters per row stay well below Postgres's 65,535-parameter limit.
const TOMBSTONE_WRITE_CHUNK_SIZE = 1000;

/**
 * Tombstone the members and drop the pack references they were reachable
 * through, in one transaction: a location nothing may serve is no longer a
 * reason to keep its pack alive, and a reference left behind would pin the
 * pack for a rewrite that has nothing to move. The pack key travels with the
 * denial, so the packs that owe a rewrite can be listed without parsing
 * addresses.
 */
const writeCorpusTombstonesTx = async (
  tx: Transaction,
  reason: CorpusTombstoneReason,
  entries: readonly CorpusTombstoneEntry[],
): Promise<void> => {
  if (entries.length === 0) {
    return;
  }
  const removed: { decisionId: SafeId<"caseLawDecision">; location: string }[] =
    [];
  const runChunked = async (
    phase: "insert" | "delete",
    start: number,
  ): Promise<void> => {
    if (start >= entries.length) {
      return;
    }
    const chunk = entries.slice(start, start + TOMBSTONE_WRITE_CHUNK_SIZE);
    if (phase === "insert") {
      // audit: skip — erasure bookkeeping; the erasure itself is audited in
      // case_law_index_jobs by its caller
      await tx
        .insert(caseLawCorpusTombstones)
        .values(
          chunk.map(({ location, decisionId }) => ({
            location: formatCorpusLocation(location),
            packKey: location.packKey,
            decisionId,
            reason,
          })),
        )
        .onConflictDoNothing();
    } else {
      const locations = chunk.map(({ location }) =>
        formatCorpusLocation(location),
      );
      const packKeys = [
        ...new Set(chunk.map(({ location }) => location.packKey)),
      ];
      const chunkRemoved = await tx
        .delete(caseLawCorpusPackRefs)
        .where(
          and(
            // The pack index bounds the scan while the exact address limits the deletion.
            inArray(caseLawCorpusPackRefs.packKey, packKeys),
            inArray(caseLawCorpusPackRefs.location, locations),
          ),
        )
        .returning({
          decisionId: caseLawCorpusPackRefs.decisionId,
          location: caseLawCorpusPackRefs.location,
        });
      for (const row of chunkRemoved) {
        removed.push(row);
      }
    }
    await runChunked(phase, start + TOMBSTONE_WRITE_CHUNK_SIZE);
  };
  await runChunked("insert", 0);
  await runChunked("delete", 0);
  // An original can be named by several decisions, and a denial holds for all.
  const owners = new Map(
    entries.map(({ location, decisionId }) => [
      formatCorpusLocation(location),
      decisionId,
    ]),
  );
  const others = new Set(
    removed.flatMap(({ decisionId, location }) =>
      decisionId === owners.get(location) ? [] : [decisionId],
    ),
  );
  if (others.size > 0) {
    logger.warn("case_law.denied_address_had_other_holders", {
      "caseLaw.decisionIds": [...others],
      "caseLaw.otherHolders": others.size,
    });
  }
};

type DeniedCaseLawAddresses = {
  decisionId: SafeId<"caseLawDecision">;
  /** Whatever the row names; only the packed addresses among them are denied. */
  addresses: Iterable<string | null | undefined>;
};

/** Record denial for the packed addresses named by the redacted rows. */
export const writeCaseLawRedactionTombstonesTx = async (
  tx: Transaction,
  denied: DeniedCaseLawAddresses,
): Promise<void> => {
  await denyCaseLawAddressesTx(tx, CORPUS_TOMBSTONE_REASON.REDACTION, denied);
};

/** Record denial for the packed addresses a withdrawn row stops naming. */
export const writeCaseLawWithdrawalTombstonesTx = async (
  tx: Transaction,
  denied: DeniedCaseLawAddresses,
): Promise<void> => {
  await denyCaseLawAddressesTx(tx, CORPUS_TOMBSTONE_REASON.WITHDRAWAL, denied);
};

const denyCaseLawAddressesTx = async (
  tx: Transaction,
  reason: CorpusTombstoneReason,
  { decisionId, addresses }: DeniedCaseLawAddresses,
): Promise<void> => {
  await writeCorpusTombstonesTx(
    tx,
    reason,
    [...new Set(addresses)].flatMap((address) => {
      if (address === null || address === undefined) {
        return [];
      }
      const location = parseCorpusLocation(address);
      return location.type === "packed" ? [{ location, decisionId }] : [];
    }),
  );
};

/** For a caller that erases outside a transaction of its own. */
export const caseLawCorpusTombstoneWriter =
  ({
    scopedDb,
    reason,
  }: CaseLawTombstoneWriterOptions): CorpusTombstoneWriter =>
  async (entries) => {
    if (entries.length > 0) {
      await scopedDb(
        async (tx) => await writeCorpusTombstonesTx(tx, reason, entries),
      );
    }
  };
