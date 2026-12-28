import { panic, Result, TaggedError } from "better-result";
import {
  and,
  asc,
  eq,
  inArray,
  isNull,
  not,
  notExists,
  or,
  sql,
} from "drizzle-orm";
import type { SQLWrapper } from "drizzle-orm";
import * as v from "valibot";

import { mapWithConcurrency } from "@stll/concurrency";
import { declareFailureClass } from "@stll/errors";

import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  CORPUS_ADDRESS_HOLD_REPORT_ID,
  CORPUS_PACK_KEY_PATTERN,
  CORPUS_STANDALONE_KEY_PATTERN,
  corpusAddressHoldReports,
  corpusAddressHolds,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { replayWrite } from "@/api/lib/case-law/replay-write";
import { lockCaseLawKeys } from "@/api/lib/db/aggregate-lock";
import { executedRows } from "@/api/lib/db/executed-rows";
import { runTransactionAfter } from "@/api/lib/db/fenced-transaction";
import { readCapped } from "@/api/lib/db/read-bounded";
import {
  timestampCasToken,
  timestampMatchesCasToken,
} from "@/api/lib/db/timestamp-cas";
import type { TimestampCasToken } from "@/api/lib/db/timestamp-cas";
import {
  CORPUS_PACK_PREFIX,
  readPackFooter,
} from "@/api/lib/legal-search/corpus-pack";
import type { CorpusObjectDelete } from "@/api/lib/legal-search/corpus-storage";
import { LIMITS } from "@/api/lib/limits";
import { failureSink } from "@/api/lib/observability/failure";
import { logger } from "@/api/lib/observability/logger";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import {
  corpusS3ObjectExists,
  deleteCorpusS3ObjectOnce,
  readCorpusS3ObjectByteLength,
  readCorpusS3Range,
} from "@/api/lib/s3";

/**
 * Removing a corpus object that writers may want again.
 *
 * Packs are content-addressed: a writer that finds an object under its key
 * uploads nothing and points its rows there. A delete request can be applied
 * after its sender gave up on it, so the object a writer found may still go.
 * The pack's address is therefore held for as long as that is possible:
 *
 * 1. {@link holdCorpusAddressTx} proves under the address lock that nothing
 *    uses the pack and records the hold in the same transaction.
 * 2. {@link sendHeldCorpusDelete} sends the one delete request, after that
 *    commit and only while the hold's send window is open.
 * 3. {@link releaseCorpusAddressHold} ends the hold once no request can still
 *    land and the object is absent.
 *
 * Standalone objects are held the same way: their keys are derived from the
 * content too, so a writer that comes back puts its bytes under the same one.
 *
 * Every writer asks {@link readHeldCorpusAddressesTx} under the same lock
 * before it relies on an object, and comes back later while it is held. A
 * decision writer reserves the address in that transaction. A statute writer
 * reserves nothing, so it asks twice: {@link askForUnheldCorpusAddresses}
 * before it uploads and {@link areStillUnheldTx} when it points its row there.
 *
 * Packs with raw members are never deleted: records copy a raw address from
 * one row to another between transactions, without asking for a hold.
 * {@link sendHeldCorpusDelete} reads the pack's members and leaves such a
 * pack alone; {@link settleCorpusAddressHolds} then ends its hold. A pack that
 * is not there gets no request either: what an upload still on its way will
 * put there is not known.
 *
 * A committed hold is all that is left to do: if its sender stops,
 * {@link settleCorpusAddressHolds} finishes the removal. So a row gives its
 * objects up in the transaction that holds them: no row names an object whose
 * delete was sent, whatever happens to the sender.
 */

const MINUTE_MS = 60 * 1000;

/*
 * How long a request can live, on one clock. The database's clock stamps the
 * attempt, closes the send window and ends the hold; no other clock decides.
 *
 *   0        the attempt is recorded, in the transaction of the hold
 *   ≤ 10     the request is signed, then the database says the window is open
 *   ≤ 10+15  the signature's own date: S3 takes one from up to 15 minutes ahead
 *   ≤ 10+30  S3 refuses the request from 15 minutes after that date
 *   45       the hold may end
 *
 * The request is signed before the question, so a sender that pauses after
 * the answer, for however long, has only a request that is ageing. It is sent
 * once: a retry would be signed again, outside this count. The signature is
 * dated by the sender's clock, so one dated more than a minute off the
 * database's clock is not sent: its date would be outside this count too.
 */
const SEND_WITHIN_MS = 10 * MINUTE_MS;

/** How far a signature's date may be from S3's clock, either way. */
const SIGNATURE_SKEW_MS = 15 * MINUTE_MS;

/** How far a signature's date may be from the database's clock, either way. */
const MAX_CLOCK_SKEW_MS = MINUTE_MS;

/** S3's clock against the database's, and the time to apply a request. */
const SETTLE_MARGIN_MS = 5 * MINUTE_MS;

/** How long after its recorded start a delete request may still be applied. */
export const CORPUS_ADDRESS_HOLD_SETTLE_MS =
  SEND_WITHIN_MS + 2 * SIGNATURE_SKEW_MS + SETTLE_MARGIN_MS;

/**
 * How long a hold may stand before it is reported. A removal that goes well
 * takes one settle time, and each request sent again takes another.
 */
export const CORPUS_ADDRESS_HOLD_OVERDUE_MS = 4 * CORPUS_ADDRESS_HOLD_SETTLE_MS;

/** How long after a report of overdue holds the next one is due. */
export const CORPUS_ADDRESS_HOLD_REPORT_AGAIN_MS = 60 * MINUTE_MS;

/** Background work: one object at a time. */
const OBJECTS_AT_ONCE = 1;

/**
 * The caller's signal, and a limit of its own for one object: a store that
 * does not answer about this one must not cost the others their turn.
 */
const forOneObject = (signal: AbortSignal): AbortSignal =>
  AbortSignal.any([
    signal,
    AbortSignal.timeout(LIMITS.corpusObjectIoTimeoutMs),
  ]);

const HOLDABLE_KEYS = [
  new RegExp(CORPUS_PACK_KEY_PATTERN, "u"),
  new RegExp(CORPUS_STANDALONE_KEY_PATTERN, "u"),
];

/** Whether an address is a whole object key, which is all the table takes. */
export const isHoldableCorpusAddress = (address: string): boolean =>
  HOLDABLE_KEYS.some((pattern) => pattern.test(address));

/** Whether the latest attempt was recorded within the last `ms`. */
const attemptedWithin = (ms: number) =>
  sql<boolean>`${corpusAddressHolds.attemptedAt} > clock_timestamp() - make_interval(secs => ${ms / 1000})`;

/**
 * Take the locks every user of these addresses takes before it relies on or
 * removes one. First among a transaction's locks (`CASE_LAW_CORPUS_LOCK_ORDER`).
 */
export const lockCorpusAddressesTx = async (
  tx: Transaction,
  addresses: readonly string[],
): Promise<void> => {
  await lockCaseLawKeys({ tx, namespace: "corpusAddress", keys: addresses });
};

/**
 * One transaction under one address's lock, taken before any lock a fenced
 * runner takes for itself: an ingestion lease locks its source row, which
 * ranks after the address.
 */
const underAddressLock = async <T>(
  { address, scopedDb }: { address: string; scopedDb: ScopedDb },
  work: (tx: Transaction) => Promise<T>,
): Promise<T> =>
  await runTransactionAfter(
    scopedDb,
    async (tx) => await lockCorpusAddressesTx(tx, [address]),
    work,
  );

/**
 * Which of these addresses are being removed. The caller holds their locks,
 * so an address left out stays free until its transaction ends.
 */
export const readHeldCorpusAddressesTx = async (
  tx: Transaction,
  addresses: readonly string[],
): Promise<ReadonlySet<string>> => {
  if (addresses.length === 0) {
    return new Set();
  }
  const rows = await tx
    .select({ address: corpusAddressHolds.address })
    .from(corpusAddressHolds)
    .where(inArray(corpusAddressHolds.address, [...new Set(addresses)]));
  return new Set(rows.map(({ address }) => address));
};

/** Addresses nobody was removing at `askedAtMs`, on the database's clock. */
export type UnheldCorpusAddresses = {
  addresses: readonly string[];
  askedAtMs: number;
};

const databaseClockMs = async (tx: Transaction): Promise<number> =>
  v.parse(
    v.object({ now_ms: v.pipe(v.number(), v.finite()) }),
    executedRows(
      await tx.execute(
        sql`SELECT (extract(epoch FROM clock_timestamp()) * 1000)::float8 AS now_ms`,
      ),
    ).at(0),
  ).now_ms;

/**
 * For a writer that reserves nothing, before it uploads to these addresses.
 * Null when one of them is held: upload nothing and come back later.
 */
export const askForUnheldCorpusAddresses = async (
  scopedDb: ScopedDb,
  addresses: readonly string[],
): Promise<UnheldCorpusAddresses | null> =>
  await runTransactionAfter(
    scopedDb,
    // Under the locks a hold is recorded under, so one this does not see is
    // recorded after the clock is read.
    async (tx) => await lockCorpusAddressesTx(tx, addresses),
    async (tx) => {
      const held = await readHeldCorpusAddressesTx(tx, addresses);
      return held.size > 0
        ? null
        : { addresses, askedAtMs: await databaseClockMs(tx) };
    },
  );

/**
 * Whether what was uploaded since the question is there to stay, asked in the
 * transaction that points a row at it, which holds the address locks.
 *
 * A hold that came and went in between would have taken the upload with it and
 * left no trace. It lasts at least {@link CORPUS_ADDRESS_HOLD_SETTLE_MS}, so
 * the answer is no once that much time has passed.
 */
export const areStillUnheldTx = async (
  tx: Transaction,
  { addresses, askedAtMs }: UnheldCorpusAddresses,
): Promise<boolean> => {
  const held = await readHeldCorpusAddressesTx(tx, addresses);
  return (
    held.size === 0 &&
    (await databaseClockMs(tx)) - askedAtMs < CORPUS_ADDRESS_HOLD_SETTLE_MS
  );
};

/**
 * Record the removal of these objects in the caller's transaction, which
 * holds their locks and has established that they may go. Commit before a
 * delete request is sent. Recording a held address again counts as another
 * attempt and restarts its settle time.
 */
export const recordCorpusAddressHoldsTx = async (
  tx: Transaction,
  addresses: readonly string[],
): Promise<void> => {
  if (addresses.length === 0) {
    return;
  }
  const attemptedAt = sql`clock_timestamp()`;
  // audit: skip — background corpus storage bookkeeping; public legal data, not user actions
  await tx
    .insert(corpusAddressHolds)
    .values(
      [...new Set(addresses)].map((address) => ({ address, attemptedAt })),
    )
    .onConflictDoUpdate({
      target: corpusAddressHolds.address,
      ...replayWrite(corpusAddressHolds, { attemptedAt }),
    });
};

type HoldCorpusAddressOptions<User> = {
  /** The pack's key. */
  address: string;
  /**
   * Whatever still relies on the pack, asked under its lock; null for nothing.
   * It answers for every stored column that can hold a packed address, statutes
   * included, and for every upload reservation whatever its status or lease:
   * a writer whose lease ran out may still settle.
   */
  findUser: (tx: Transaction) => Promise<User | null>;
};

export type HoldCorpusAddressOutcome<User> =
  { type: "held" } | { type: "in-use"; user: User };

/**
 * Hold a pack nothing uses, in the caller's transaction. Commit before the
 * delete request is sent. Holding a held pack again records another attempt
 * and restarts its settle time. One pack per transaction, unless the caller
 * locked all of them at once: address locks are taken in one call.
 */
export const holdCorpusAddressTx = async <User>(
  tx: Transaction,
  { address, findUser }: HoldCorpusAddressOptions<User>,
): Promise<HoldCorpusAddressOutcome<User>> => {
  await lockCorpusAddressesTx(tx, [address]);
  const user = await findUser(tx);
  if (user !== null) {
    return { type: "in-use", user };
  }
  await recordCorpusAddressHoldsTx(tx, [address]);
  return { type: "held" };
};

type SendHeldCorpusDeleteOptions = {
  address: string;
  scopedDb: ScopedDb;
  signal: AbortSignal;
};

/** Why a stored object may not be deleted, whatever its hold says. */
type UndeletableCorpusObject =
  /** The object is a pack with raw members and stays. */
  | "raw-members"
  /** The pack is not there, so what a late upload will put there is unknown. */
  | "absent";

/**
 * Whether the pack at this address may go, from its own list of members; null
 * when it may. One that cannot be read throws: it is not known to be free of
 * raw members.
 */
const whyPackStays = async (
  address: string,
  signal: AbortSignal,
): Promise<UndeletableCorpusObject | null> => {
  const byteLength = await readCorpusS3ObjectByteLength(address, signal);
  if (byteLength === null) {
    return "absent";
  }
  const footer = await readPackFooter({
    byteLength,
    readRange: async (range) =>
      await readCorpusS3Range({ key: address, ...range, signal }),
  });
  return footer
    .unwrap("A pack is kept unless its list of members can be read")
    .members.some(({ kind }) => kind === "raw")
    ? "raw-members"
    : null;
};

/** Why a signed delete was not sent. */
type UnsentCorpusDelete =
  /** The window closed, or the hold is gone: hold the object again first. */
  | "refused"
  /** The signature's date is too far from the database's clock. */
  | "clock_skew";

export type SendHeldCorpusDeleteOutcome =
  | "sent" // The store accepted the request.
  | UnsentCorpusDelete
  | UndeletableCorpusObject;

/**
 * Send the one delete request of a held object. Only `sent` sent anything. A
 * failure throws and leaves open whether the request will be applied. Either
 * way the hold stands until it is released.
 */
export const sendHeldCorpusDelete = async ({
  address,
  scopedDb,
  signal,
}: SendHeldCorpusDeleteOptions): Promise<SendHeldCorpusDeleteOutcome> => {
  const bounded = forOneObject(signal);
  // A pack's key is its members, so the answer holds for as long as it is there.
  const stays = address.startsWith(CORPUS_PACK_PREFIX)
    ? await whyPackStays(address, bounded)
    : null;
  if (stays !== null) {
    return stays;
  }
  return await deleteCorpusS3ObjectOnce(address, {
    signal: bounded,
    refuse: async (signedAt): Promise<UnsentCorpusDelete | null> => {
      const hold = (
        await scopedDb(
          async (tx) =>
            await tx
              .select({
                now: sql`extract(epoch from clock_timestamp()) * 1000`.mapWith(
                  Number,
                ),
              })
              .from(corpusAddressHolds)
              .where(
                and(
                  eq(corpusAddressHolds.address, address),
                  attemptedWithin(SEND_WITHIN_MS),
                ),
              ),
        )
      ).at(0);
      if (hold === undefined) {
        return "refused";
      }
      const skewMs = signedAt.epochMilliseconds - hold.now;
      if (Math.abs(skewMs) <= MAX_CLOCK_SKEW_MS) {
        return null;
      }
      logger.warn("corpus_address_holds.clock_skew", {
        "corpusAddressHolds.skewMs": Math.round(skewMs),
      });
      return "clock_skew";
    },
  });
};

export type HeldCorpusDelete = {
  address: string;
  sent: Result<SendHeldCorpusDeleteOutcome, unknown>;
};

type SendRecordedCorpusDeletesOptions = {
  addresses: readonly string[];
  scopedDb: ScopedDb;
  signal: AbortSignal;
};

/**
 * Send the deletes of holds that were just committed, and say how each one
 * went. One that failed does not stop the others.
 */
export const sendRecordedCorpusDeletes = async ({
  addresses,
  scopedDb,
  signal,
}: SendRecordedCorpusDeletesOptions): Promise<HeldCorpusDelete[]> =>
  await mapWithConcurrency({
    items: addresses,
    limit: OBJECTS_AT_ONCE,
    operation: async (address) => ({
      address,
      sent: await Result.tryPromise({
        try: async () =>
          await sendHeldCorpusDelete({ address, scopedDb, signal }),
        catch: (cause) => cause,
      }),
    }),
  });

export class CorpusObjectNotDeletedError extends TaggedError(
  "CorpusObjectNotDeletedError",
)<{
  message: string;
  address: string;
}> {}

/**
 * Whether a row relies on an object, asked under its address lock. The answer
 * has to stand until the transaction ends.
 */
type CorpusObjectInUse = (tx: Transaction, address: string) => Promise<boolean>;

type DeleteHeldCorpusObjectOptions = {
  isInUse: CorpusObjectInUse;
  scopedDb: ScopedDb;
};

/**
 * Deletes one standalone object nothing relies on any more, through a hold.
 * Rejects when a row does, and when the store did not accept the delete; the
 * removal is then finished from the hold.
 */
export const deleteHeldCorpusObject =
  ({ isInUse, scopedDb }: DeleteHeldCorpusObjectOptions): CorpusObjectDelete =>
  async (address, signal) => {
    const held = await underAddressLock({ address, scopedDb }, async (tx) => {
      if (await isInUse(tx, address)) {
        return false;
      }
      await recordCorpusAddressHoldsTx(tx, [address]);
      return true;
    });
    const outcome = held
      ? await sendHeldCorpusDelete({ address, scopedDb, signal })
      : "in-use";
    if (outcome !== "sent") {
      await Promise.reject(
        new CorpusObjectNotDeletedError({
          message: `The delete of ${address} was not sent: ${outcome}`,
          address,
        }),
      );
    }
  };

export type ReleaseCorpusAddressHoldOutcome =
  /** The object is gone for good and writers may use the address again. */
  | { type: "released" }
  /** A request may still land; ask again later. */
  | { type: "unsettled" }
  /** No request can still land and the object is there: delete it again. */
  | { type: "stored" }
  | { type: "not-held" };

type ReleaseCorpusAddressHoldOptions = {
  address: string;
  scopedDb: ScopedDb;
  signal: AbortSignal;
  /** Test seam; production asks the corpus bucket. It must throw rather than guess. */
  exists?: (key: string, signal: AbortSignal) => Promise<boolean>;
};

/** Strict: an unanswered question throws instead of reading as an absence. */
const corpusObjectExists = async (
  key: string,
  signal: AbortSignal,
): Promise<boolean> =>
  await corpusS3ObjectExists(key, signal, {
    mode: "maintenance-strict",
    signal,
  });

type HoldState =
  | { type: "not-held" }
  | { type: "unsettled" }
  /** `attempt` names the latest attempt, and so this hold and no later one. */
  | { type: "settled"; attempt: TimestampCasToken };

const readHoldTx = async (
  tx: Transaction,
  address: string,
): Promise<HoldState> => {
  const hold = (
    await tx
      .select({
        attempt: timestampCasToken(corpusAddressHolds.attemptedAt),
        unsettled: attemptedWithin(CORPUS_ADDRESS_HOLD_SETTLE_MS),
      })
      .from(corpusAddressHolds)
      .where(eq(corpusAddressHolds.address, address))
  ).at(0);
  if (hold === undefined) {
    return { type: "not-held" };
  }
  return hold.unsettled
    ? { type: "unsettled" }
    : { type: "settled", attempt: hold.attempt };
};

/**
 * End the hold of this attempt and no later one; false when it is not the
 * current one. The caller holds the address lock and has established that the
 * hold is over.
 */
const endHoldTx = async (
  tx: Transaction,
  { address, attempt }: { address: string; attempt: TimestampCasToken },
): Promise<boolean> => {
  // audit: skip — background corpus storage bookkeeping; public legal data, not user actions
  const ended = await tx
    .delete(corpusAddressHolds)
    .where(
      and(
        eq(corpusAddressHolds.address, address),
        timestampMatchesCasToken(corpusAddressHolds.attemptedAt, attempt),
      ),
    )
    .returning({ address: corpusAddressHolds.address });
  return ended.length > 0;
};

/**
 * End a hold whose removal is over. The store is asked outside a transaction:
 * no row is pointed at an upload made while the address is held, so an absence
 * seen once no request can still land is the end of the removal, even when an
 * upload that will be refused arrives after it. It says nothing about a later
 * hold, so only the one it was asked for is ended. A failed question throws
 * and the hold stays.
 */
export const releaseCorpusAddressHold = async ({
  address,
  scopedDb,
  signal,
  exists = corpusObjectExists,
}: ReleaseCorpusAddressHoldOptions): Promise<ReleaseCorpusAddressHoldOutcome> => {
  const before = await scopedDb(async (tx) => await readHoldTx(tx, address));
  if (before.type !== "settled") {
    return before;
  }
  if (await exists(address, forOneObject(signal))) {
    return { type: "stored" };
  }
  const outcome = await underAddressLock({ address, scopedDb }, async (tx) => {
    // Asked again: since the question above another attempt may have been
    // recorded, which may not have been applied yet, or the hold released.
    const now = await readHoldTx(tx, address);
    if (now.type !== "settled") {
      return now;
    }
    return (await endHoldTx(tx, { address, attempt: before.attempt }))
      ? { type: "released" as const }
      : { type: "replaced" as const };
  });
  // A later hold has settled meanwhile: ask the store about that one.
  return outcome.type === "replaced"
    ? await releaseCorpusAddressHold({ address, scopedDb, signal, exists })
    : outcome;
};

type RenewedHold =
  | { type: "renewed"; attempt: TimestampCasToken }
  /** The hold is gone, or somebody else recorded an attempt meanwhile. */
  | { type: "left" }
  /** A row relies on the object, so its hold has ended. */
  | { type: "in-use" };

/** Record one more attempt for a settled hold. The caller holds its lock. */
const renewSettledHoldTx = async (
  tx: Transaction,
  { address, isInUse }: { address: string; isInUse: CorpusObjectInUse },
): Promise<RenewedHold> => {
  const hold = await readHoldTx(tx, address);
  if (hold.type !== "settled") {
    return { type: "left" };
  }
  if (await isInUse(tx, address)) {
    await endHoldTx(tx, { address, attempt: hold.attempt });
    return { type: "in-use" };
  }
  await recordCorpusAddressHoldsTx(tx, [address]);
  const renewed = await tx
    .select({ attempt: timestampCasToken(corpusAddressHolds.attemptedAt) })
    .from(corpusAddressHolds)
    .where(eq(corpusAddressHolds.address, address));
  return {
    type: "renewed",
    attempt: renewed.at(0)?.attempt ?? panic("A recorded hold is gone"),
  };
};

type SettledHold =
  /** Absent for good: writers may use the address again. */
  | "released"
  /** Still stored, so the delete was sent again. */
  | "sent-again"
  /** A pack with raw members: it stays, and its hold is over. */
  | "kept"
  /** A row relies on it: it stays, and its hold is over. */
  | "in-use"
  /** The database did not let the request go; a later run tries again. */
  | "unsent"
  /** Somebody else is at it. */
  | "left";

const settleHold = async ({
  address,
  isInUse,
  scopedDb,
  signal,
}: SendHeldCorpusDeleteOptions & {
  isInUse: CorpusObjectInUse;
}): Promise<SettledHold> => {
  const release = await releaseCorpusAddressHold({ address, scopedDb, signal });
  switch (release.type) {
    case "released":
      return "released";
    case "unsettled":
    case "not-held":
      return "left";
    case "stored":
      break;
    default:
      release satisfies never;
      return panic(`Unhandled release: ${String(release)}`);
  }
  const renewed = await underAddressLock(
    { address, scopedDb },
    async (tx) => await renewSettledHoldTx(tx, { address, isInUse }),
  );
  if (renewed.type !== "renewed") {
    return renewed.type;
  }
  const { attempt } = renewed;
  const sent = await sendHeldCorpusDelete({ address, scopedDb, signal });
  switch (sent) {
    case "sent":
      return "sent-again";
    case "refused":
    case "clock_skew":
      return "unsent";
    case "absent":
      return "left";
    case "raw-members":
      // This attempt sent nothing and the hold had settled before it, so no
      // request can still land.
      await underAddressLock(
        { address, scopedDb },
        async (tx) => await endHoldTx(tx, { address, attempt }),
      );
      return "kept";
    default:
      sent satisfies never;
      return panic(`Unhandled send: ${String(sent)}`);
  }
};

/**
 * Send a hold whose settling failed to the end of the queue, so failures that
 * stay cannot fill every run. Restarting its settle time is always safe.
 */
const postponeHoldTx = async (
  tx: Transaction,
  address: string,
): Promise<void> => {
  if ((await readHoldTx(tx, address)).type === "settled") {
    await recordCorpusAddressHoldsTx(tx, [address]);
  }
};

const settleFailure = failureSink({
  event: "corpus_address_holds.settle_failed",
  expected: [],
});

/**
 * One turn at a hold failed, whatever the cause. A warning: the hold stays
 * and is tried again, and one that keeps failing becomes overdue, which
 * {@link reportCorpusAddressHoldAges} reports as an error.
 */
class CorpusRemovalUnfinishedError extends TaggedError(
  "CorpusRemovalUnfinishedError",
)<{
  message: string;
  cause: unknown;
}> {
  static {
    declareFailureClass(this, "corpus_removal_unfinished");
  }
}

export type SettleCorpusAddressHoldsResult = Record<
  SettledHold | "failed",
  number
>;

type SettleCorpusAddressHoldsOptions = {
  isInUse: CorpusObjectInUse;
  limit: number;
  scopedDb: ScopedDb;
  signal: AbortSignal;
};

/**
 * Finish the removals whose requests can no longer land, oldest first. A
 * failure is reported and leaves its hold for a later run.
 */
export const settleCorpusAddressHolds = async ({
  isInUse,
  limit,
  scopedDb,
  signal,
}: SettleCorpusAddressHoldsOptions): Promise<SettleCorpusAddressHoldsResult> => {
  if (!Number.isInteger(limit) || limit < 1) {
    return panic("The number of holds to settle must be a positive integer");
  }
  const due = await scopedDb(
    async (tx) =>
      await tx
        .select({ address: corpusAddressHolds.address })
        .from(corpusAddressHolds)
        .where(not(attemptedWithin(CORPUS_ADDRESS_HOLD_SETTLE_MS)))
        .orderBy(
          asc(corpusAddressHolds.attemptedAt),
          asc(corpusAddressHolds.address),
        )
        .limit(limit),
  );
  const outcomes = await mapWithConcurrency({
    items: due,
    limit: OBJECTS_AT_ONCE,
    operation: async ({ address }): Promise<SettledHold | "failed"> => {
      signal.throwIfAborted();
      const settled = await Result.tryPromise({
        try: async () =>
          await settleHold({ address, isInUse, scopedDb, signal }),
        catch: (cause) => cause,
      });
      if (Result.isOk(settled)) {
        return settled.value;
      }
      // A run told to stop has not failed on this object.
      signal.throwIfAborted();
      observeFailure(
        new CorpusRemovalUnfinishedError({
          message: "A turn at finishing the removal of a corpus object failed",
          cause: settled.error,
        }),
        {
          sink: settleFailure,
          ctx: { operation: "settleCorpusAddressHolds" },
        },
      );
      const postponed = await Result.tryPromise({
        try: async () =>
          await underAddressLock(
            { address, scopedDb },
            async (tx) => await postponeHoldTx(tx, address),
          ),
        catch: (cause) => cause,
      });
      if (Result.isError(postponed)) {
        observeFailure(postponed.error, {
          sink: settleFailure,
          ctx: { operation: "settleCorpusAddressHolds", step: "postpone" },
        });
      }
      return "failed";
    },
  });
  const count = (of: SettledHold | "failed"): number =>
    outcomes.filter((outcome) => outcome === of).length;
  return {
    released: count("released"),
    "sent-again": count("sent-again"),
    kept: count("kept"),
    "in-use": count("in-use"),
    unsent: count("unsent"),
    left: count("left"),
    failed: count("failed"),
  };
};

/** The most holds one report counts. */
export const CORPUS_ADDRESS_HOLDS_COUNTED = 1000;

/**
 * By the clock as it stands: a transaction that began before a hold became
 * overdue, and waited since, must not take it for one that is not.
 */
const overdueSql = (createdAt: SQLWrapper) =>
  sql<boolean>`${createdAt} < clock_timestamp() - make_interval(secs => ${CORPUS_ADDRESS_HOLD_OVERDUE_MS / 1000})`;

/**
 * The longest-standing holds: however many there are, the index gives these
 * without reading the others.
 */
export const oldestCorpusAddressHoldsQuery = (
  tx: Pick<Transaction, "select">,
  limit: number,
) =>
  tx
    .select({
      address: corpusAddressHolds.address,
      ageMs:
        sql`extract(epoch from clock_timestamp() - ${corpusAddressHolds.createdAt}) * 1000`.mapWith(
          Number,
        ),
      overdue: overdueSql(corpusAddressHolds.createdAt),
    })
    .from(corpusAddressHolds)
    .orderBy(asc(corpusAddressHolds.createdAt), asc(corpusAddressHolds.address))
    .limit(limit);

/**
 * Take the report that holds are overdue, if it is due: the last one is long
 * enough ago, also when no hold was overdue for a while since. One dated after
 * the present was made before the clock was set back and says nothing about
 * how long ago: it is due, or it would silence the report until the clock
 * caught up. One statement compares and sets, so of runs side by side one
 * takes it.
 */
const takeOverdueReportTx = async (tx: Transaction): Promise<boolean> => {
  const reportedAt = sql`clock_timestamp()`;
  const write = replayWrite(corpusAddressHoldReports, {
    reportedAt,
    endedAt: null,
  });
  // audit: skip — background corpus storage bookkeeping; public legal data, not user actions
  const taken = await tx
    .insert(corpusAddressHoldReports)
    .values({ id: CORPUS_ADDRESS_HOLD_REPORT_ID, reportedAt })
    .onConflictDoUpdate({
      target: corpusAddressHoldReports.id,
      set: write.set,
      setWhere:
        and(
          write.setWhere,
          or(
            sql`${corpusAddressHoldReports.reportedAt} <= clock_timestamp() - make_interval(secs => ${CORPUS_ADDRESS_HOLD_REPORT_AGAIN_MS / 1000})`,
            sql`${corpusAddressHoldReports.reportedAt} > clock_timestamp()`,
          ),
        ) ?? panic("The overdue report requires its predicate"),
    })
    .returning({ id: corpusAddressHoldReports.id });
  return taken.length > 0;
};

/** End the last report once no hold is overdue; whether this call ended it. */
const endOverdueReportTx = async (tx: Transaction): Promise<boolean> => {
  const write = replayWrite(corpusAddressHoldReports, {
    endedAt: sql`clock_timestamp()`,
  });
  // No index serves a condition on the running clock, so it is asked of the
  // oldest hold alone: if that one is not overdue, none is.
  const oldest = tx
    .select({ createdAt: corpusAddressHolds.createdAt })
    .from(corpusAddressHolds)
    .orderBy(asc(corpusAddressHolds.createdAt), asc(corpusAddressHolds.address))
    .limit(1)
    .as("oldest");
  // audit: skip — background corpus storage bookkeeping; public legal data, not user actions
  const ended = await tx
    .update(corpusAddressHoldReports)
    .set(write.set)
    .where(
      and(
        write.setWhere,
        isNull(corpusAddressHoldReports.endedAt),
        notExists(
          tx
            .select({ createdAt: oldest.createdAt })
            .from(oldest)
            .where(overdueSql(oldest.createdAt)),
        ),
      ),
    )
    .returning({ id: corpusAddressHoldReports.id });
  return ended.length > 0;
};

/**
 * Report how long holds have stood. Writers of a held address only wait, and
 * every new attempt restarts the settle time, so a removal that starts over
 * again and again shows in the age of its hold, which no attempt changes.
 *
 * While any hold is overdue the report is an error, at most once in each
 * {@link CORPUS_ADDRESS_HOLD_REPORT_AGAIN_MS}, whichever replica runs it and
 * however many holds there are. Between those, and when none is overdue any
 * more, it is information, so whatever watches errors is free to see others.
 */
export const reportCorpusAddressHoldAges = async (
  scopedDb: ScopedDb,
): Promise<void> => {
  const { oldest, more, overdue, change } = await scopedDb(async (tx) => {
    const read = await readCapped(
      (limit) => oldestCorpusAddressHoldsQuery(tx, limit),
      CORPUS_ADDRESS_HOLDS_COUNTED,
    );
    const holds = {
      oldest: read.type === "complete" ? read.rows : read.shown,
      more: read.type === "partial",
    };
    const overdueCount = holds.oldest.filter((hold) => hold.overdue).length;
    if (overdueCount > 0) {
      const taken = await takeOverdueReportTx(tx);
      return {
        ...holds,
        overdue: overdueCount,
        change: taken ? "report-due" : "none",
      } as const;
    }
    const ended = await endOverdueReportTx(tx);
    return {
      ...holds,
      overdue: overdueCount,
      change: ended ? "ended" : "none",
    } as const;
  });
  // A count that reaches the cap of a cut read may go on past it.
  const counted = (count: number): string =>
    more && count === CORPUS_ADDRESS_HOLDS_COUNTED
      ? `${count}+`
      : String(count);
  const held = counted(oldest.length);
  if (change === "ended") {
    logger.info("corpus_address_holds.overdue_ended", {
      "corpusAddressHolds.held": held,
    });
  }
  const first = oldest.at(0);
  if (first === undefined) {
    return;
  }
  const attributes = {
    "corpusAddressHolds.held": held,
    "corpusAddressHolds.overdue": counted(overdue),
    "corpusAddressHolds.oldestAddress": first.address,
    "corpusAddressHolds.oldestAgeMinutes": Math.floor(first.ageMs / MINUTE_MS),
  };
  if (change === "report-due") {
    logger.error("corpus_address_holds.overdue", attributes);
    return;
  }
  logger.info("corpus_address_holds.oldest", attributes);
};
