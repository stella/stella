import { panic, Result } from "better-result";

import { maxOf, minOf } from "@stll/collections";
import { mapWithConcurrency } from "@stll/concurrency";
import { sha256Hex } from "@stll/sha256/bun";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { corpusMemberLayout } from "@/api/env-base";
import type { SafeId } from "@/api/lib/branded-types";
import type { StoredCorpusValidationError } from "@/api/lib/errors/tagged-errors";
import {
  CORPUS_UPLOAD_TRANSFER_MARGIN_MS,
  enqueueCaseLawCorpusUploadIntentCleanups,
  reserveCaseLawCorpusUploadIntents,
  reserveNewCaseLawCorpusUploadIntents,
} from "@/api/lib/legal-search/case-law-corpus-upload-intents";
import type {
  CaseLawCorpusUploadReservationInput,
  CaseLawCorpusUploadReservations,
  StagedCorpusReservations,
} from "@/api/lib/legal-search/case-law-corpus-upload-intents";
import { prepareCorpusAst } from "@/api/lib/legal-search/corpus-ast";
import {
  formatCorpusLocation,
  parseCorpusLocation,
} from "@/api/lib/legal-search/corpus-location";
import {
  CORPUS_PACK_MAX_BYTES,
  corpusPackMemberWeight,
  planCorpusPacks,
  putCorpusPacks,
} from "@/api/lib/legal-search/corpus-pack-writer";
import type {
  CorpusPackMemberInput,
  PackedMemberLocations,
} from "@/api/lib/legal-search/corpus-pack-writer";
import {
  corpusPayloadFrames,
  fulltextBytesOf,
} from "@/api/lib/legal-search/corpus-payload-frames";
import {
  corpusKeys,
  planCorpusDocumentWrite,
  writeCorpusDocument,
} from "@/api/lib/legal-search/corpus-storage";
import type {
  CorpusPayload,
  WriteCorpusResult,
} from "@/api/lib/legal-search/corpus-storage";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import type { S3CredentialRefreshOptions } from "@/api/lib/s3/credential-guard";

/**
 * One ingestion batch, one transfer.
 *
 * The pipeline processes a page of decisions one at a time, and each one used
 * to PUT its three payloads as it went. Their bytes are all available before
 * any of them has to be durable, so the batch collects them instead: under
 * the `packs` layout they become members of a single immutable object, and
 * under `objects` they are written as the standalone objects the corpus has
 * always held. Which one a deployment runs is configuration, not a property
 * of this code path.
 *
 * Order, per pack: plan every decision (an unchanged or empty payload
 * contributes no member), encode one pack, reserve an upload intent for every
 * decision in it, transfer it, and drop its bytes. Only then does each
 * decision settle its row, under its own fence. A decision whose settlement
 * fails leaves its members in the pack unreferenced; its reservation is what
 * makes them discoverable, and reclaiming them never denies the addresses a
 * retry re-derives.
 *
 * A caller that truly has one decision opens a batch for that decision and
 * flushes it: the same path, rather than a second writer with its own rules.
 */

type CorpusPackSettleOutcome =
  /** The row now records the payload, or a newer write already did. */
  | { type: "settled" }
  /** The decision was redacted or removed while the batch was written. */
  | { type: "redacted-or-missing" }
  /** The row could not be settled now; the caller holds its cursor. */
  | { type: "retry" };

type CorpusPackSettle = (args: {
  intentId: SafeId<"caseLawCorpusUploadIntent">;
  /** The addresses to store, or null where the payload carries no document. */
  written: WriteCorpusResult | null;
}) => Promise<CorpusPackSettleOutcome>;

export type CorpusPackBatchEntry = {
  decisionId: SafeId<"caseLawDecision">;
  /** Partitions the pack key space; a batch writes one pack per value. */
  jurisdiction: string;
  payload: CorpusPayload;
  /** The corpus write the row already records, or null for none. */
  stored: WriteCorpusResult | null;
  /** Applies the row CAS under the decision's fence once the bytes are durable. */
  settle: CorpusPackSettle;
};

export type CorpusPackBatchOutcome =
  | { type: "settled" }
  | { type: "redacted-or-missing" }
  /**
   * Not now: another writer holds this decision's reservation, an address it
   * needs is being removed, or its row moved since it was read.
   */
  | { type: "busy" }
  | { type: "retry" }
  | { type: "failed"; error: unknown };

export type CorpusPackBatchOutcomes = Map<
  SafeId<"caseLawDecision">,
  CorpusPackBatchOutcome
>;

export type CorpusPackBatch = {
  enqueue: (
    entry: CorpusPackBatchEntry,
  ) => Result<void, StoredCorpusValidationError>;
  /**
   * Write the batch and settle its rows. Every enqueued decision appears in
   * the result, so a caller can fold the outcomes back into its own. A
   * failure that stops the batch before its decisions have outcomes is
   * returned rather than raised: it is the batch's answer about this page,
   * not a fault of the loop that ran it.
   */
  flush: () => Promise<Result<CorpusPackBatchOutcomes, unknown>>;
  /**
   * Make a new decision's payloads durable before its row is inserted, so
   * the row is inserted already settled. Offered only by a batch that shares
   * one pack among the new decisions it is writing at once; null when the
   * payload could not be staged, and the row is then written pending and
   * its payload enqueued as before. A decision that reaches its row write
   * with nothing to stage passes null, so the pack does not wait for it.
   */
  stageBeforeRow?: (
    entry: CorpusPackStageEntry | null,
  ) => Promise<StagedCorpusWrite | null>;
};

const stagedCorpusWriteBrand = Symbol("stella.stagedCorpusWrite");

/**
 * A decision's payloads, durable in a pack and owned by an active upload
 * reservation. The only value a row may be inserted settled from, or a stored
 * row replaced from: it is made here, after the transfer landed, and nowhere
 * else, so no such write can point at payloads that were never written.
 */
export type StagedCorpusWrite = {
  readonly [stagedCorpusWriteBrand]: true;
  readonly intentId: SafeId<"caseLawCorpusUploadIntent">;
  readonly written: WriteCorpusResult;
  /** The UTF-8 size of the full text the pack stores (`fulltextBytesOf`). */
  readonly fulltextBytes: number | null;
};

export type CorpusPackStageEntry = {
  decisionId: SafeId<"caseLawDecision">;
  jurisdiction: string;
  payload: CorpusPayload;
};

type StagedPlan = {
  decisionId: SafeId<"caseLawDecision">;
  jurisdiction: string;
  members: CorpusPackMemberInput[];
  contentHash: string;
  /** The UTF-8 size of the full text the text member frames (`fulltextBytesOf`). */
  fulltextBytes: number | null;
};

/** A staged decision's write and every member address its pack gave it. */
export type LandedStage = {
  write: StagedCorpusWrite;
  locations: PackedMemberLocations;
};

const stagedCorpusWrite = (
  intentId: SafeId<"caseLawCorpusUploadIntent">,
  written: WriteCorpusResult,
  fulltextBytes: number | null,
): StagedCorpusWrite => ({
  [stagedCorpusWriteBrand]: true,
  intentId,
  written,
  fulltextBytes,
});

/**
 * Stage new decisions' payloads ahead of their rows: plan each, pack them
 * per jurisdiction under the ceiling, reserve every decision of a pack, and
 * transfer it. A decision comes back staged only once its pack landed under
 * its reservation; any other answer is null, and that decision is written
 * the way it was before this stage existed (pending row, then the batch's
 * pack). Never throws: a failure costs the stage, not the decisions.
 */
export const stageNewCorpusPayloads = async ({
  scopedDb,
  putPacks,
  signal,
  s3Policy,
  entries,
}: {
  scopedDb: ScopedDb;
  putPacks: typeof putCorpusPacks;
  signal?: AbortSignal;
  s3Policy?: S3CredentialRefreshOptions;
  entries: readonly CorpusPackStageEntry[];
}): Promise<Map<SafeId<"caseLawDecision">, StagedCorpusWrite>> => {
  const staged = new Map<SafeId<"caseLawDecision">, StagedCorpusWrite>();
  // An aborted batch reserves and compresses nothing: its decisions stop at
  // their own abort checks, and any still writing takes the unstaged path.
  if (signal?.aborted === true) {
    return staged;
  }
  // A decision named twice in one stage would share one reservation; both
  // take the unstaged path instead.
  const counts = new Map<SafeId<"caseLawDecision">, number>();
  for (const { decisionId } of entries) {
    counts.set(decisionId, (counts.get(decisionId) ?? 0) + 1);
  }
  // One decision's frames at a time, as the batch's own flush compresses them.
  const planned = (
    await mapWithConcurrency({
      items: entries.filter(({ decisionId }) => counts.get(decisionId) === 1),
      limit: 1,
      operation: planStagedEntry,
    })
  ).flatMap((outcome) => (outcome.type === "planned" ? [outcome.plan] : []));
  const { staged: landed } = await stagePlans({
    scopedDb,
    putPacks,
    rows: { type: "new" },
    planned,
    ...(signal === undefined ? {} : { signal }),
    ...(s3Policy === undefined ? {} : { s3Policy }),
  });
  for (const [decisionId, { write }] of landed) {
    staged.set(decisionId, write);
  }
  return staged;
};

/** One decision's members as the bulk transform stored them, digest beside. */
export type FramedCorpusMember = {
  kind: CorpusPackMemberInput["kind"];
  /** The member's footer hash: the document's, or a raw member's envelope's. */
  contentHash: string;
  /** The stored frame, exactly as a pack keeps it. */
  bytes: Uint8Array;
  /** SHA-256 of `bytes`, as the transform recorded it. */
  sha256: string;
};

export type FramedCorpusStageEntry = {
  decisionId: SafeId<"caseLawDecision">;
  jurisdiction: string;
  /** The document's content hash, which the row's corpus pointers carry. */
  contentHash: string;
  /** The UTF-8 size of the full text the text member frames. */
  fulltextBytes: number | null;
  /** Its text, sections and ast frames, and any other member that rides with them. */
  members: readonly FramedCorpusMember[];
};

/**
 * Whether a stage's decisions have rows yet: new ones are staged to be
 * inserted, stored ones to have their rows replaced, reserved for the work
 * that may take the reservations over when it is started again.
 */
type StagedDecisionRows =
  { type: "new" } | { type: "stored"; reservedFor: string };

/** What one pack's stage came to. */
type PackStage = {
  landed: ReadonlyMap<SafeId<"caseLawDecision">, LandedStage>;
  /**
   * Stored decisions whose new files would lie at addresses readers refuse.
   * The same members make the same pack, so staging them again answers the
   * same. Never a new decision's: an address covers its decision's id.
   */
  refused: readonly SafeId<"caseLawDecision">[];
  /** What is left of the longest lease another writer holds on one of them. */
  heldForMs: number | null;
  /**
   * Why the pack's transfer failed, when it did: nothing landed, but the
   * members refused before it stay refused.
   */
  transferFailure?: { cause: unknown };
};

const longestOf = (durations: readonly (number | null)[]): number | null => {
  const held = durations.filter((duration) => duration !== null);
  return held.length === 0 ? null : maxOf(held);
};

type FramedCorpusStage = {
  staged: Map<SafeId<"caseLawDecision">, LandedStage>;
  refused: ReadonlySet<SafeId<"caseLawDecision">>;
  heldForMs: number | null;
  packFailures: readonly unknown[];
};

/**
 * Stage decisions whose members a bulk transform already framed: the same
 * packing, reservation and transfer as `stageNewCorpusPayloads`, which stays
 * the only way a pack is put, without planning the frames again. Each
 * member's bytes are checked against the digest the transform recorded before
 * anything is packed, so a pack only ever takes the bytes the transform
 * wrote; a mismatch panics, since the shard that held it was admitted whole.
 *
 * Every entry must carry its text, sections and ast frames, as a row's
 * corpus pointers name all three. A decision comes back with every address
 * its pack gave it (a raw member's among them) only once that pack landed
 * under its reservation; one whose addresses readers refuse is in `refused`,
 * and one reserved elsewhere (for `heldForMs` at most), whose pack did
 * not land or whose row does not stand as `rows` says is absent, and the
 * caller treats it as not loaded.
 */
export const stageFramedCorpusPayloads = async ({
  scopedDb,
  putPacks,
  signal,
  s3Policy,
  rows,
  entries,
}: {
  scopedDb: ScopedDb;
  putPacks: typeof putCorpusPacks;
  signal?: AbortSignal;
  s3Policy?: S3CredentialRefreshOptions;
  rows: StagedDecisionRows;
  entries: readonly FramedCorpusStageEntry[];
}): Promise<FramedCorpusStage> => {
  if (signal?.aborted === true) {
    return {
      staged: new Map(),
      refused: new Set(),
      heldForMs: null,
      packFailures: [signal.reason],
    };
  }
  if (
    new Set(entries.map(({ decisionId }) => decisionId)).size !== entries.length
  ) {
    return panic("A framed stage names a decision twice");
  }
  const planned = entries.map((entry): StagedPlan => {
    const kinds = new Set(entry.members.map(({ kind }) => kind));
    if (
      kinds.size !== entry.members.length ||
      !kinds.has("text") ||
      !kinds.has("sections") ||
      !kinds.has("ast")
    ) {
      return panic(
        `Framed members of ${entry.decisionId} are not one text, sections and ast frame each`,
      );
    }
    for (const member of entry.members) {
      if (sha256Hex(member.bytes) !== member.sha256) {
        return panic(
          `Framed ${member.kind} member of ${entry.decisionId} does not match its digest`,
        );
      }
    }
    return {
      decisionId: entry.decisionId,
      jurisdiction: entry.jurisdiction,
      members: entry.members.map(({ kind, contentHash, bytes }) => ({
        documentId: entry.decisionId,
        kind,
        contentHash,
        bytes,
      })),
      contentHash: entry.contentHash,
      fulltextBytes: entry.fulltextBytes,
    };
  });
  return await stagePlans({
    scopedDb,
    putPacks,
    rows,
    planned,
    ...(signal === undefined ? {} : { signal }),
    ...(s3Policy === undefined ? {} : { s3Policy }),
  });
};

/**
 * Reserve a pack's decisions as their rows stand: a new decision is reserved
 * only while nothing stores it, a stored one only while its row is there and
 * not redacted, under the fence redaction waits on.
 */
const reserveStagedRows = async (
  rows: StagedDecisionRows,
  options: Parameters<typeof reserveNewCaseLawCorpusUploadIntents>[0],
): Promise<
  Result<
    { reserved: StagedCorpusReservations } & Omit<PackStage, "landed">,
    unknown
  >
> => {
  switch (rows.type) {
    case "new":
      return Result.ok({
        reserved: await reserveNewCaseLawCorpusUploadIntents(options),
        refused: [],
        heldForMs: null,
      });
    case "stored":
      return (
        await reserveCaseLawCorpusUploadIntents({
          ...options,
          reservedFor: rows.reservedFor,
        })
      ).map((outcomes) => {
        const reserved = [...outcomes].flatMap(([decisionId, outcome]) =>
          outcome.type === "reserved" ? [{ decisionId, ...outcome }] : [],
        );
        const refused = [...outcomes].flatMap(([decisionId, outcome]) =>
          outcome.type === "denied" ? [decisionId] : [],
        );
        const [first] = reserved;
        return {
          refused,
          heldForMs: longestOf(
            [...outcomes.values()].map((outcome) =>
              outcome.type === "busy" ? outcome.leaseRemainingMs : null,
            ),
          ),
          reserved:
            first === undefined
              ? { type: "none" }
              : {
                  type: "reserved",
                  intents: new Map(
                    reserved.map(({ decisionId, intentId }) => [
                      decisionId,
                      intentId,
                    ]),
                  ),
                  // One reservation call gives every decision the same lease.
                  leaseEndsMs: first.leaseEndsMs,
                },
        };
      });
    default:
      rows satisfies never;
      return panic("Unhandled staged decision rows");
  }
};

/**
 * Pack planned decisions per jurisdiction under the ceiling, one pack in
 * flight at a time, and keep what landed. Never throws: a pack that did not
 * land costs its decisions their stage, and its cause is reported.
 */
const stagePlans = async ({
  scopedDb,
  putPacks,
  signal,
  s3Policy,
  rows,
  planned,
}: {
  scopedDb: ScopedDb;
  putPacks: typeof putCorpusPacks;
  signal?: AbortSignal;
  s3Policy?: S3CredentialRefreshOptions;
  rows: StagedDecisionRows;
  planned: readonly StagedPlan[];
}): Promise<FramedCorpusStage> => {
  const staged = new Map<SafeId<"caseLawDecision">, LandedStage>();
  const refused = new Set<SafeId<"caseLawDecision">>();
  const leases: (number | null)[] = [];
  const packFailures: unknown[] = [];
  const byJurisdiction = new Map<string, StagedPlan[]>();
  for (const plan of planned) {
    const group = byJurisdiction.get(plan.jurisdiction);
    if (group === undefined) {
      byJurisdiction.set(plan.jurisdiction, [plan]);
    } else {
      group.push(plan);
    }
  }
  const packs = [...byJurisdiction].flatMap(([jurisdiction, group]) =>
    packedGroups(group).map((packGroup) => ({ jurisdiction, packGroup })),
  );
  // One pack in flight at a time: each is buffered whole before it transfers.
  const landed = await mapWithConcurrency({
    items: packs,
    limit: 1,
    operation: async ({ jurisdiction, packGroup }) =>
      (
        await Result.tryPromise({
          try: async () =>
            await stagePack({
              scopedDb,
              putPacks,
              jurisdiction,
              rows,
              group: packGroup,
              ...(signal === undefined ? {} : { signal }),
              ...(s3Policy === undefined ? {} : { s3Policy }),
            }),
          catch: (cause) => cause,
        })
      ).andThen((outcome) => outcome),
  });
  for (const pack of landed) {
    if (Result.isError(pack)) {
      packFailures.push(pack.error);
      // Its decisions take the unstaged path; the cause is still reported.
      observeFailure(pack.error, {
        sink: stagedPackNotLanded,
        ctx: { step: "stageNewCorpusPayloads" },
      });
      continue;
    }
    for (const decisionId of pack.value.refused) {
      refused.add(decisionId);
    }
    const { transferFailure } = pack.value;
    if (transferFailure !== undefined) {
      packFailures.push(transferFailure.cause);
      observeFailure(transferFailure.cause, {
        sink: stagedPackNotLanded,
        ctx: { step: "stageNewCorpusPayloads" },
      });
      continue;
    }
    for (const [decisionId, landedStage] of pack.value.landed) {
      staged.set(decisionId, landedStage);
    }
    leases.push(pack.value.heldForMs);
  }
  return { staged, refused, heldForMs: longestOf(leases), packFailures };
};

/**
 * The transfer of packs whose upload reservations are already made. A
 * transfer that throws (an abort, a store fault) did not land any more than
 * one that answers with an error, so both come back as an error with the
 * cause kept: the caller hands the reservations to cleanup on either, or
 * they would hold their decisions for the lease and refuse the next write.
 */
const transferReserved = async (
  putPacks: typeof putCorpusPacks,
  options: Parameters<typeof putCorpusPacks>[0],
): Promise<Result<void, unknown>> => {
  const attempt = await Result.tryPromise({
    try: async () => await putPacks(options),
    catch: (cause) => cause,
  });
  return Result.isError(attempt) ? attempt : attempt.value;
};

/** A staged pack that did not land; its decisions were written pending. */
const stagedPackNotLanded = failureSink({
  event: "case_law.ingestion.staged_pack_not_landed",
  expected: [],
});

/**
 * Why a new decision is not staged. Either way it takes the unstaged path,
 * whose own write meets the same answer and handles it as it always has.
 */
type StagedEntryOutcome =
  | { type: "planned"; plan: StagedPlan }
  | { type: "unstaged"; reason: "ast-unprepared" | "nothing-to-put" };

/** A new decision's pack members, once its payload has something to put. */
const planStagedEntry = async (
  entry: CorpusPackStageEntry,
): Promise<StagedEntryOutcome> => {
  const prepared = prepareCorpusAst({
    ast: entry.payload.ast,
    fallbackText: entry.payload.text,
  });
  if (prepared.isErr()) {
    return { type: "unstaged", reason: "ast-unprepared" };
  }
  const payload = { ...entry.payload, ast: prepared.value.ast };
  const plan = planCorpusDocumentWrite({
    ...payload,
    documentId: entry.decisionId,
    jurisdiction: entry.jurisdiction,
    stored: null,
  });
  if (plan.type !== "put") {
    return { type: "unstaged", reason: "nothing-to-put" };
  }
  const frames = await corpusPayloadFrames(payload);
  const member = (
    kind: CorpusPackMemberInput["kind"],
    bytes: Uint8Array,
  ): CorpusPackMemberInput => ({
    documentId: entry.decisionId,
    kind,
    contentHash: plan.written.contentHash,
    bytes,
  });
  return {
    type: "planned",
    plan: {
      decisionId: entry.decisionId,
      jurisdiction: entry.jurisdiction,
      members: [
        member("text", frames.text),
        member("sections", frames.sections),
        member("ast", frames.ast),
      ],
      contentHash: plan.written.contentHash,
      // The text member is framed from this text (`corpusPayloadFrames`).
      fulltextBytes: fulltextBytesOf(payload.text),
    },
  };
};

const stagePack = async ({
  scopedDb,
  putPacks,
  jurisdiction,
  rows,
  group,
  signal,
  s3Policy,
}: {
  scopedDb: ScopedDb;
  putPacks: typeof putCorpusPacks;
  jurisdiction: string;
  rows: StagedDecisionRows;
  group: readonly StagedPlan[];
  signal?: AbortSignal;
  s3Policy?: S3CredentialRefreshOptions;
}): Promise<Result<PackStage, unknown>> => {
  const landed = new Map<SafeId<"caseLawDecision">, LandedStage>();
  // Aborted between packs: reserve nothing more; the decisions stop at
  // their own abort checks.
  if (signal?.aborted === true) {
    return Result.ok({ landed, refused: [], heldForMs: null });
  }
  const packed = await planCorpusPacks({
    jurisdiction,
    documents: group.map(({ members }) => members),
  });
  if (Result.isError(packed)) {
    return Result.err(packed.error);
  }
  const addressed = group.map((plan) => {
    const locations =
      packed.value.locations.get(plan.decisionId) ??
      panic("Staged members lost their addresses");
    return {
      decisionId: plan.decisionId,
      locations,
      packKey: solePackKey(locations),
      written: packedWrite(locations, plan.contentHash),
      fulltextBytes: plan.fulltextBytes,
    };
  });
  const reservation = await reserveStagedRows(rows, {
    reservations: addressed.map(({ decisionId, packKey, written }) => ({
      contentHash: written.contentHash,
      decisionId,
      written,
      packKey,
      origin: "transfer",
    })),
    scopedDb,
  });
  if (Result.isError(reservation)) {
    return Result.err(reservation.error);
  }
  const { reserved, refused, heldForMs } = reservation.value;
  // No decision's row stood as the stage was told, another writer holds each
  // one's reservation, readers refuse its addresses, or the pack's address is
  // being removed: nothing to stage, and nothing failed.
  if (reserved.type === "none") {
    return Result.ok({ landed, refused, heldForMs });
  }
  const transferSignal = leaseTransferSignal({
    leases: [reserved.leaseEndsMs],
    signal,
    nowMs: performance.now(),
  });
  const transferred = await transferReserved(putPacks, {
    packs: packed.value.packs,
    ...(s3Policy === undefined ? {} : { s3Policy }),
    ...(transferSignal === undefined ? {} : { signal: transferSignal }),
  });
  if (Result.isError(transferred)) {
    await enqueueCaseLawCorpusUploadIntentCleanups({
      intentIds: [...reserved.intents.values()],
      scopedDb,
    });
    return Result.ok({
      landed,
      refused,
      heldForMs: null,
      transferFailure: { cause: transferred.error },
    });
  }
  for (const { decisionId, locations, written, fulltextBytes } of addressed) {
    const intentId = reserved.intents.get(decisionId);
    if (intentId !== undefined) {
      landed.set(decisionId, {
        write: stagedCorpusWrite(intentId, written, fulltextBytes),
        locations,
      });
    }
  }
  return Result.ok({ landed, refused, heldForMs });
};

/**
 * How a batch's payloads reach object storage.
 *
 * The layout and the client that serves it are one choice, so they travel as
 * one value: an `objects` batch never calls the pack transfer, and a `packs`
 * batch calls the object writer only for a decision readers refuse at its
 * packed addresses. Were they separable, a caller could hand over a client
 * this batch never reaches and the deployment's own bucket client would serve
 * the write instead — silently, because a default is not a call site.
 */
export type CorpusTransfer =
  | {
      layout: "packs";
      putPacks: typeof putCorpusPacks;
      writeObjects: typeof writeCorpusDocument;
    }
  | { layout: "objects"; writeObjects: typeof writeCorpusDocument };

/**
 * The signal a transfer runs under: the batch's own, and the deadline of the
 * reservations it covers, `CORPUS_UPLOAD_TRANSFER_MARGIN_MS` before the
 * earliest lease. Cleanup may take a reservation over once its lease ends, so
 * a transfer still running by then is abandoned rather than left to land
 * after cleanup released what it wrote.
 */
export const reservedTransferSignal = ({
  reserved,
  signal,
  nowMs,
}: {
  reserved: CaseLawCorpusUploadReservations;
  signal: AbortSignal | undefined;
  /** On the monotonic clock the leases' ends are stated on. */
  nowMs: number;
}): AbortSignal | undefined =>
  leaseTransferSignal({
    leases: [...reserved.values()].flatMap((reservation) =>
      reservation.type === "reserved" ? [reservation.leaseEndsMs] : [],
    ),
    signal,
    nowMs,
  });

/**
 * The caller's signal, ending as well `CORPUS_UPLOAD_TRANSFER_MARGIN_MS`
 * before the earliest of these leases: a transfer is over before cleanup
 * may take its reservations. At once when that time has passed.
 */
const leaseTransferSignal = ({
  leases,
  signal,
  nowMs,
}: {
  leases: readonly number[];
  signal: AbortSignal | undefined;
  nowMs: number;
}): AbortSignal | undefined => {
  if (leases.length === 0) {
    return signal;
  }
  const remainingMs = minOf(leases) - CORPUS_UPLOAD_TRANSFER_MARGIN_MS - nowMs;
  const deadline =
    remainingMs > 0
      ? AbortSignal.timeout(remainingMs)
      : AbortSignal.abort(
          new DOMException("The upload reservation lapsed", "TimeoutError"),
        );
  return signal === undefined ? deadline : AbortSignal.any([signal, deadline]);
};

/** Whether any decision of a transfer holds a reservation that owns its bytes. */
const ownsAny = (reserved: CaseLawCorpusUploadReservations): boolean =>
  [...reserved.values()].some(({ type }) => type === "reserved");

/** What the deployment transfers through; the layout is configuration. */
export const deployedCorpusTransfer = (): CorpusTransfer => {
  const layout = corpusMemberLayout();
  switch (layout) {
    case "packs":
      return {
        layout,
        putPacks: putCorpusPacks,
        writeObjects: writeCorpusDocument,
      };
    case "objects":
      return { layout, writeObjects: writeCorpusDocument };
    default:
      layout satisfies never;
      return panic(`Unhandled corpus member layout: ${String(layout)}`);
  }
};

export type CorpusPackBatchOptions = {
  scopedDb: ScopedDb;
  signal?: AbortSignal;
  s3Policy?: S3CredentialRefreshOptions;
  /**
   * How this batch's payloads reach object storage. Production reads the
   * deployment; a test names the layout it exercises and the client that
   * serves it.
   */
  transfer?: CorpusTransfer;
};

type PlannedEntry = {
  entry: CorpusPackBatchEntry;
  /** The three payloads to transfer, or none for a decision that writes nothing. */
  members: CorpusPackMemberInput[];
  /** Where this decision's payloads will be once the transfer lands. */
  written: WriteCorpusResult | null;
  /** What the reservation owns; never null, so cleanup always has targets. */
  reserved: WriteCorpusResult;
  packKey: string | null;
  origin: CaseLawCorpusUploadReservationInput["origin"];
};

const packedWrite = (
  locations: PackedMemberLocations,
  contentHash: string,
): WriteCorpusResult => ({
  textKey: formatCorpusLocation(
    locations.text ?? panic("Packed text member lost"),
  ),
  sectionsKey: formatCorpusLocation(
    locations.sections ?? panic("Packed sections member lost"),
  ),
  astKey: formatCorpusLocation(
    locations.ast ?? panic("Packed ast member lost"),
  ),
  contentHash,
});

/**
 * The one pack a decision's payloads went into.
 *
 * A reservation records a single pack key, so a decision spread over two
 * packs would leave the second owned by nothing. The planner keeps a
 * document whole; this reads that back rather than trusting it, because the
 * alternative to a crash here is bytes in storage no cleanup can claim.
 */
const solePackKey = (locations: PackedMemberLocations): string => {
  const keys = new Set(Object.values(locations).map(({ packKey }) => packKey));
  return keys.size === 1
    ? ([...keys].at(0) ?? panic("Packed member lost its pack"))
    : panic(
        `Packed members of one decision span ${keys.size} packs: ${[...keys].join(", ")}`,
      );
};

/**
 * The decisions that travel in one pack.
 *
 * A decision's three payloads stay together: they settle as one row, and an
 * address inside a pack the row does not otherwise reach into would leave the
 * reservation naming two packs. The writer holds to that too, so a decision
 * heavier than the ceiling is alone in its group and lands in one oversized
 * pack rather than being split. The bound counts what the writer will buffer,
 * footer included, so a group is one pack and a failed transfer costs the
 * decisions of one pack.
 */
const packedGroups = <Entry extends { members: CorpusPackMemberInput[] }>(
  planned: readonly Entry[],
): Entry[][] => {
  const groups: Entry[][] = [];
  let current: Entry[] = [];
  let currentBytes = 0;
  for (const entry of planned) {
    if (entry.members.length === 0) {
      continue;
    }
    const weight = entry.members.reduce(
      (total, { bytes }) => total + corpusPackMemberWeight(bytes),
      0,
    );
    if (current.length > 0 && currentBytes + weight > CORPUS_PACK_MAX_BYTES) {
      groups.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(entry);
    currentBytes += weight;
  }
  if (current.length > 0) {
    groups.push(current);
  }
  return groups;
};

/**
 * The same write as three standalone objects. Only pack members are ever
 * denied (erasing an object deletes it), so these addresses are readable.
 * Nothing is kept from the row, which is what `stored: null` says.
 */
const asStandaloneObjects = ({
  entry,
  reserved: { contentHash },
}: PlannedEntry): PlannedEntry => ({
  entry: { ...entry, stored: null },
  members: [],
  written: null,
  reserved: {
    ...corpusKeys({
      documentId: entry.decisionId,
      jurisdiction: entry.jurisdiction,
      contentHash,
    }),
    contentHash,
  },
  packKey: null,
  origin: "transfer",
});

/** Reservations in a fixed order, so concurrent batches take rows alike. */
const reservationsFor = (
  planned: readonly PlannedEntry[],
): CaseLawCorpusUploadReservationInput[] =>
  [...planned]
    // Decision ids, not words: this fixes the order rows are locked in.
    .toSorted((left, right) =>
      left.entry.decisionId < right.entry.decisionId ? -1 : 1,
    )
    .map((entry) => ({
      contentHash: entry.reserved.contentHash,
      decisionId: entry.entry.decisionId,
      written: entry.written ?? entry.reserved,
      packKey: entry.packKey,
      origin: entry.origin,
    }));

export const openCorpusPackBatch = ({
  scopedDb,
  signal,
  s3Policy,
  transfer = deployedCorpusTransfer(),
}: CorpusPackBatchOptions): CorpusPackBatch => {
  const entries: CorpusPackBatchEntry[] = [];
  const outcomes: CorpusPackBatchOutcomes = new Map();
  /** Refused at the addresses they were planned for; written last, as objects. */
  const denied: PlannedEntry[] = [];

  const settleReserved = async (
    planned: PlannedEntry,
    intentId: SafeId<"caseLawCorpusUploadIntent">,
  ): Promise<CorpusPackBatchOutcome> => {
    const settled = await Result.tryPromise({
      try: async () =>
        await planned.entry.settle({ intentId, written: planned.written }),
      catch: (cause) => cause,
    });
    if (Result.isError(settled)) {
      return { type: "failed", error: settled.error };
    }
    switch (settled.value.type) {
      case "settled":
        return { type: "settled" };
      case "redacted-or-missing":
        return { type: "redacted-or-missing" };
      case "retry":
        return { type: "retry" };
      default:
        settled.value satisfies never;
        return panic(`Unhandled settlement: ${String(settled.value)}`);
    }
  };

  /** Everything in this group failed the same way, for the same reason. */
  const failGroup = (group: readonly PlannedEntry[], error: unknown): void => {
    for (const { entry } of group) {
      outcomes.set(entry.decisionId, { type: "failed", error });
    }
  };

  const plan = async (
    entry: CorpusPackBatchEntry,
  ): Promise<PlannedEntry | null> => {
    const planned = planCorpusDocumentWrite({
      ...entry.payload,
      documentId: entry.decisionId,
      jurisdiction: entry.jurisdiction,
      stored: entry.stored,
    });
    switch (planned.type) {
      case "skipped-empty":
        // Nothing to store, but the row's mirror still has to settle, and the
        // reservation still owns the keys this write would have taken had the
        // payload carried a document.
        return {
          entry,
          members: [],
          written: null,
          reserved: {
            ...corpusKeys({
              documentId: entry.decisionId,
              jurisdiction: entry.jurisdiction,
              contentHash: planned.contentHash,
            }),
            contentHash: planned.contentHash,
          },
          packKey: null,
          origin: "row",
        };
      case "skipped-unchanged": {
        // The row keeps the addresses it has; where those are members of a
        // pack, the reservation names that pack so cleanup asks the same
        // liveness question about it as any other.
        const stored = parseCorpusLocation(planned.written.textKey);
        return {
          entry,
          members: [],
          written: planned.written,
          reserved: planned.written,
          packKey: stored.type === "packed" ? stored.packKey : null,
          origin: "row",
        };
      }
      case "put": {
        const frames = await corpusPayloadFrames(entry.payload);
        const member = (
          kind: CorpusPackMemberInput["kind"],
          bytes: Uint8Array,
        ): CorpusPackMemberInput => ({
          documentId: entry.decisionId,
          kind,
          contentHash: planned.written.contentHash,
          bytes,
        });
        return {
          entry,
          members: [
            member("text", frames.text),
            member("sections", frames.sections),
            member("ast", frames.ast),
          ],
          // Filled in by the transfer below, once the addresses exist.
          written: null,
          reserved: planned.written,
          packKey: null,
          origin: "transfer",
        };
      }
      default:
        planned satisfies never;
        return panic(`Unhandled corpus write plan: ${String(planned)}`);
    }
  };

  /**
   * Plan one pack, reserve its decisions, transfer it, and let its bytes go.
   * The reservation comes first because an object that lands while its rows
   * do not is only recoverable if something recorded that it was going to.
   */
  const transferPack = async (
    group: PlannedEntry[],
    putPacks: typeof putCorpusPacks,
  ): Promise<void> => {
    const jurisdiction =
      group.at(0)?.entry.jurisdiction ?? panic("Empty pack group");
    const packed = await planCorpusPacks({
      jurisdiction,
      documents: group.map(({ members }) => members),
    });
    if (Result.isError(packed)) {
      failGroup(group, packed.error);
      return;
    }
    for (const member of group) {
      const locations = packed.value.locations.get(member.entry.decisionId);
      if (locations === undefined) {
        panic("Planned members lost their addresses");
      }
      member.written = packedWrite(locations, member.reserved.contentHash);
      member.packKey = solePackKey(locations);
    }
    const reserved = await reserveCaseLawCorpusUploadIntents({
      reservations: reservationsFor(group),
      scopedDb,
    });
    if (Result.isError(reserved)) {
      failGroup(group, reserved.error);
      return;
    }
    if (!ownsAny(reserved.value)) {
      // Another writer holds every decision of the pack, or none may be
      // written: a pack nothing reserved would land with no owner.
      await settleGroup(group, reserved.value);
      return;
    }
    const transferSignal = reservedTransferSignal({
      reserved: reserved.value,
      signal,
      nowMs: performance.now(),
    });
    const transferred = await transferReserved(putPacks, {
      packs: packed.value.packs,
      ...(s3Policy === undefined ? {} : { s3Policy }),
      ...(transferSignal === undefined ? {} : { signal: transferSignal }),
    });
    if (Result.isError(transferred)) {
      await releaseReservations(reserved.value);
      failGroup(group, transferred.error);
      return;
    }
    await settleGroup(group, reserved.value);
  };

  const releaseReservations = async (
    reserved: CaseLawCorpusUploadReservations,
  ): Promise<void> => {
    await enqueueCaseLawCorpusUploadIntentCleanups({
      intentIds: [...reserved.values()].flatMap((reservation) =>
        reservation.type === "reserved" ? [reservation.intentId] : [],
      ),
      scopedDb,
    });
  };

  /**
   * The object layout: three standalone objects per contributing decision.
   *
   * Nothing is shared here, so a write that fails is one decision's failure.
   * Failing its page-mates would reclaim objects that already landed, and a
   * decision that fails the same way on every attempt would take its whole
   * page down with it for ever.
   */
  const transferObjects = async (
    group: PlannedEntry[],
    writeObjects: typeof writeCorpusDocument,
  ): Promise<void> => {
    for (const entry of group) {
      entry.written = entry.reserved;
    }
    const reserved = await reserveCaseLawCorpusUploadIntents({
      reservations: reservationsFor(group),
      scopedDb,
    });
    if (Result.isError(reserved)) {
      failGroup(group, reserved.error);
      return;
    }
    const transferSignal = reservedTransferSignal({
      reserved: reserved.value,
      signal,
      nowMs: performance.now(),
    });
    const written: PlannedEntry[] = [];
    const abandoned: SafeId<"caseLawCorpusUploadIntent">[] = [];
    for (const entry of group) {
      if (reserved.value.get(entry.entry.decisionId)?.type !== "reserved") {
        // Not this batch's to write: an object nothing reserved would land
        // with no owner. It settles as busy or redacted, writing nothing.
        written.push(entry);
        continue;
      }
      const attempt = await Result.tryPromise({
        try: async () =>
          await writeObjects(
            {
              ...entry.entry.payload,
              documentId: entry.entry.decisionId,
              jurisdiction: entry.entry.jurisdiction,
              stored: entry.entry.stored,
            },
            {
              ...(transferSignal === undefined
                ? {}
                : { signal: transferSignal }),
              ...(s3Policy === undefined ? {} : { s3Policy }),
            },
          ),
        catch: (cause) => cause,
      });
      const stored = attempt.andThen((outcome) => outcome);
      if (Result.isOk(stored)) {
        written.push(entry);
        continue;
      }
      outcomes.set(entry.entry.decisionId, {
        type: "failed",
        error: stored.error,
      });
      const reservation = reserved.value.get(entry.entry.decisionId);
      if (reservation?.type === "reserved") {
        abandoned.push(reservation.intentId);
      }
    }
    if (abandoned.length > 0) {
      await enqueueCaseLawCorpusUploadIntentCleanups({
        intentIds: abandoned,
        scopedDb,
      });
    }
    await settleGroup(written, reserved.value);
  };

  const settleGroup = async (
    group: readonly PlannedEntry[],
    reserved: CaseLawCorpusUploadReservations,
  ): Promise<void> => {
    // Sequential on purpose: each settlement is one short transaction that
    // fences one decision against redaction, and the handle they run on is
    // the batch's own.
    const orphaned: SafeId<"caseLawCorpusUploadIntent">[] = [];
    for (const entry of group) {
      const reservation = reserved.get(entry.entry.decisionId);
      if (reservation === undefined || reservation.type === "redacted") {
        outcomes.set(entry.entry.decisionId, { type: "redacted-or-missing" });
        continue;
      }
      if (reservation.type === "denied") {
        denied.push(entry);
        continue;
      }
      if (reservation.type !== "reserved") {
        reservation.type satisfies "busy" | "held" | "moved";
        outcomes.set(entry.entry.decisionId, { type: "busy" });
        continue;
      }
      // Each settlement is one short transaction fencing one decision, so
      // they are sequential by construction: the batch owns the handle and
      // the rows must be taken one at a time.
      const outcome = await settleReserved(entry, reservation.intentId);
      outcomes.set(entry.entry.decisionId, outcome);
      if (outcome.type === "failed") {
        orphaned.push(reservation.intentId);
      }
    }
    if (orphaned.length > 0) {
      await enqueueCaseLawCorpusUploadIntentCleanups({
        intentIds: orphaned,
        scopedDb,
      });
    }
  };

  return {
    enqueue: (entry) => {
      const prepared = prepareCorpusAst({
        ast: entry.payload.ast,
        fallbackText: entry.payload.text,
      });
      if (prepared.isErr()) {
        return prepared;
      }
      entries.push({
        ...entry,
        payload: {
          ...entry.payload,
          ast: prepared.value.ast,
        },
      });
      return Result.ok(undefined);
    },
    flush: async () =>
      await Result.tryPromise({
        try: async () => {
          if (entries.length === 0) {
            return outcomes;
          }
          const planned: PlannedEntry[] = [];
          for (const entry of entries) {
            const prepared = await plan(entry);
            if (prepared !== null) {
              planned.push(prepared);
            }
          }
          entries.length = 0;

          const transferring = planned.filter(
            ({ members }) => members.length > 0,
          );
          if (transferring.length > 0) {
            switch (transfer.layout) {
              case "packs":
                // One pack per jurisdiction and per ceiling-sized group: the
                // key space is partitioned by jurisdiction, and the writer
                // buffers a whole pack before it transfers it.
                for (const [, group] of groupByJurisdiction(transferring)) {
                  for (const packGroup of packedGroups(group)) {
                    // db-await-in-loop: one transfer per pack; the writer buffers a whole ceiling-sized pack before it transfers
                    await transferPack(packGroup, transfer.putPacks);
                  }
                }
                break;
              case "objects":
                await transferObjects(transferring, transfer.writeObjects);
                break;
              default:
                transfer satisfies never;
                return panic(`Unhandled corpus transfer: ${String(transfer)}`);
            }
          }

          // A decision that stores nothing still settles its mirror, under a
          // reservation of its own.
          const settling = planned.filter(
            ({ members }) => members.length === 0,
          );
          if (settling.length > 0) {
            const reserved = await reserveCaseLawCorpusUploadIntents({
              reservations: reservationsFor(settling),
              scopedDb,
            });
            if (Result.isError(reserved)) {
              failGroup(settling, reserved.error);
            } else {
              await settleGroup(settling, reserved.value);
            }
          }

          const refused = denied.splice(0);
          if (refused.length > 0) {
            await transferObjects(
              refused.map(asStandaloneObjects),
              transfer.writeObjects,
            );
            if (denied.length > 0) {
              return panic("A standalone corpus object was denied");
            }
          }
          return outcomes;
        },
        catch: (cause) => cause,
      }),
  };
};

const groupByJurisdiction = (
  planned: readonly PlannedEntry[],
): Map<string, PlannedEntry[]> => {
  const groups = new Map<string, PlannedEntry[]>();
  for (const plan of planned) {
    const forJurisdiction = groups.get(plan.entry.jurisdiction);
    if (forJurisdiction === undefined) {
      groups.set(plan.entry.jurisdiction, [plan]);
      continue;
    }
    forJurisdiction.push(plan);
  }
  return groups;
};
