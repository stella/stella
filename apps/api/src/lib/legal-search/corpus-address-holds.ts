import { and, eq, inArray, sql } from "drizzle-orm";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { corpusAddressHolds } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { replayWrite } from "@/api/lib/case-law/replay-write";
import { lockCaseLawKeys } from "@/api/lib/db/aggregate-lock";
import {
  timestampCasToken,
  timestampMatchesCasToken,
} from "@/api/lib/db/timestamp-cas";
import type { TimestampCasToken } from "@/api/lib/db/timestamp-cas";
import { logger } from "@/api/lib/observability/logger";
import { corpusS3ObjectExists, deleteCorpusS3ObjectOnce } from "@/api/lib/s3";

/**
 * Removing a corpus pack that writers may want again.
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
 * Every writer asks {@link readHeldCorpusAddressesTx} under the same lock
 * before it relies on a pack, and comes back later while it is held. Nobody
 * asks for standalone objects, so the table takes pack keys only.
 *
 * Packs with raw members are outside the protocol: records copy a raw
 * address from one row to another between transactions, without asking for a
 * hold. A remover must leave such a pack alone.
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
  const attemptedAt = sql`clock_timestamp()`;
  // audit: skip — background corpus storage bookkeeping; public legal data, not user actions
  await tx
    .insert(corpusAddressHolds)
    .values({ address, attemptedAt })
    .onConflictDoUpdate({
      target: corpusAddressHolds.address,
      ...replayWrite(corpusAddressHolds, { attemptedAt }),
    });
  return { type: "held" };
};

type SendHeldCorpusDeleteOptions = {
  address: string;
  scopedDb: ScopedDb;
  signal: AbortSignal;
};

/** Why a delete was not sent. Nothing went out, and the hold still stands. */
type UnsentCorpusDelete =
  /** The window closed, or the hold is gone: hold the pack again first. */
  | "refused"
  /** The signature's date is too far from the database's clock. */
  | "clock_skew";

/**
 * Send the one delete request of a held pack. Only `sent` sent anything. A
 * failure throws and leaves open whether the request will be applied. Either
 * way the hold stands until it is released.
 */
export const sendHeldCorpusDelete = async ({
  address,
  scopedDb,
  signal,
}: SendHeldCorpusDeleteOptions): Promise<"sent" | UnsentCorpusDelete> =>
  await deleteCorpusS3ObjectOnce(address, {
    signal,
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
 * End a hold whose removal is over. The store is asked outside a transaction:
 * nothing uploads to a held address, so an absence seen once no request can
 * still land stays true for as long as that hold stands. It says nothing
 * about a later hold, so only the one it was asked for is ended. A failed
 * question throws and the hold stays.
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
  if (await exists(address, signal)) {
    return { type: "stored" };
  }
  const outcome = await scopedDb(async (tx) => {
    await lockCorpusAddressesTx(tx, [address]);
    // Asked again: since the question above another attempt may have been
    // recorded, which may not have been applied yet, or the hold released.
    const now = await readHoldTx(tx, address);
    if (now.type !== "settled") {
      return now;
    }
    // audit: skip — background corpus storage bookkeeping; public legal data, not user actions
    const ended = await tx
      .delete(corpusAddressHolds)
      .where(
        and(
          eq(corpusAddressHolds.address, address),
          timestampMatchesCasToken(
            corpusAddressHolds.attemptedAt,
            before.attempt,
          ),
        ),
      )
      .returning({ address: corpusAddressHolds.address });
    return ended.length > 0
      ? { type: "released" as const }
      : { type: "replaced" as const };
  });
  // A later hold has settled meanwhile: ask the store about that one.
  return outcome.type === "replaced"
    ? await releaseCorpusAddressHold({ address, scopedDb, signal, exists })
    : outcome;
};
