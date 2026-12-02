import { Result, TaggedError } from "better-result";
import { type FileHandle, open } from "node:fs/promises";
import path from "node:path";
import * as v from "valibot";

import { listingIdentityKey } from "@stll/case-law-ingestion-core/ingestion-types";

import {
  type EcjCelexVariant,
  ecjListingIdentity,
} from "@/api/handlers/case-law/ingestion/adapters/eu-ecj";
import { selectHeldIdentityKeys } from "@/api/handlers/case-law/ingestion/reconciliation-engine";
import type { CaseLawIngestionHandle } from "@/api/lib/case-law/maintenance-lane";
import { lockCaseLawSourceIngestionLease } from "@/api/lib/db/aggregate-lock";
import { ConcurrentModificationError } from "@/api/lib/errors/tagged-errors";
import { errorTag } from "@/api/lib/errors/utils";
import type { CaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import {
  tipVariantSchema,
  type TipWriteOutcome,
} from "@/api/scripts/eu-ecj-maintenance/tip";

export class MaintenanceJournalError extends TaggedError(
  "MaintenanceJournalError",
)<{
  message: string;
}> {}

export type Journal = (entry: unknown) => Promise<void>;

type AttemptOutcome = TipWriteOutcome | { type: "interrupted"; reason: string };

type HeldReader = (
  variants: readonly EcjCelexVariant[],
) => Promise<ReadonlySet<string>>;

/** Use a fresh bounded handle after cancellation and verify lease ownership in the read transaction. */
export const heldForTipSettlement =
  (
    cleanupDb: CaseLawIngestionHandle,
    lease: CaseLawSourceIngestionLease,
  ): HeldReader =>
  async (variants) =>
    await selectHeldIdentityKeys(
      async (read) =>
        await cleanupDb(async (tx) => {
          const owned = await lockCaseLawSourceIngestionLease({
            tx,
            sourceId: lease.source.id,
            leaseToken: lease.leaseToken,
          });
          if (!owned) {
            throw new ConcurrentModificationError({
              message: "EU maintenance settlement lease was lost",
            });
          }
          return await read(tx);
        }),
      {
        identities: variants.map(ecjListingIdentity),
        sourceId: lease.source.id,
        requireDetail: true,
      },
    );

type TipAttemptJournal<T> = {
  journal: Journal;
  readHeld: HeldReader;
  ingest: (variant: EcjCelexVariant) => Promise<TipWriteOutcome>;
  work: (attempt: (variant: EcjCelexVariant) => Promise<void>) => Promise<T>;
};

const settle = async (
  variant: EcjCelexVariant,
  readHeld: HeldReader,
  pipeline?: AttemptOutcome,
) => {
  const key = listingIdentityKey(ecjListingIdentity(variant));
  if (key === null) {
    return { type: "unverified", reason: "invalid-identity" } as const;
  }
  const held = await Result.tryPromise(async () => await readHeld([variant]));
  if (held.isErr()) {
    return { type: "unverified", reason: errorTag(held.error) } as const;
  }
  if (held.value.has(key)) {
    return { type: "written" } as const;
  }
  if (
    pipeline?.type === "unavailable" ||
    pipeline?.type === "rejected" ||
    pipeline?.type === "publisher-server-error"
  ) {
    return { type: "not-written" } as const;
  }
  // Detail can be absent after a committed observation. Absence of held
  // detail cannot prove that the pipeline never wrote a row.
  return { type: "unverified", reason: "no-held-detail" } as const;
};

/** A durable intent precedes each attempt. Its settlement precedes the next. */
export const withTipAttemptJournal = async <T>({
  journal,
  readHeld,
  ingest,
  work,
}: TipAttemptJournal<T>): Promise<T> =>
  await work(async (variant) => {
    await journal({ type: "intent", variant });
    let pipeline: AttemptOutcome | undefined;
    try {
      const result = await Result.tryPromise(async () => await ingest(variant));
      if (result.isErr()) {
        pipeline = { type: "interrupted", reason: errorTag(result.error) };
        throw result.error;
      }
      pipeline = result.value;
    } finally {
      const outcome = await settle(variant, readHeld, pipeline);
      await journal({ type: "settled", variant, outcome, pipeline });
    }
  });

export const appendJournal =
  (file: FileHandle): Journal =>
  async (entry) => {
    await file.writeFile(`${JSON.stringify(entry)}\n`);
    await file.sync();
  };

export const createJournal = async (filePath: string) => {
  const file = await open(filePath, "wx", 0o600);
  const synced = await Result.tryPromise(async () => {
    const directory = await open(path.dirname(filePath), "r");
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  });
  if (synced.isErr()) {
    await file.close();
    throw synced.error;
  }
  return file;
};

const MAX_JOURNAL_BYTES = 2 * 1024 * 1024;
const recordType = v.object({ type: v.string() });
const attemptRecord = v.object({ variant: tipVariantSchema });

/** Recover an inactive results file before a new apply. A torn final line is
 * discarded; only complete, synced intents can have reached the pipeline. */
export const recoverJournal = async ({
  path: filePath,
  maxVariants,
  signal,
  readHeld,
}: {
  path: string;
  maxVariants: number;
  signal: AbortSignal;
  readHeld: HeldReader;
}) => {
  const file = await open(filePath, "r+");
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > MAX_JOURNAL_BYTES) {
      throw new MaintenanceJournalError({
        message: "Expected a bounded maintenance results file",
      });
    }
    const buffer = Buffer.alloc(stat.size);
    const { bytesRead } = await file.read(buffer, 0, stat.size, 0);
    if (bytesRead !== stat.size) {
      throw new MaintenanceJournalError({
        message: "The maintenance results file changed during recovery",
      });
    }
    const completeLength = buffer.lastIndexOf(10) + 1;
    const [scope, ...lines] = buffer
      .subarray(0, completeLength)
      .toString()
      .split("\n");
    const header: unknown = JSON.parse(scope ?? "null");
    if (v.parse(recordType, header).type !== "apply-scope") {
      throw new MaintenanceJournalError({
        message: "Expected a tip-apply results file",
      });
    }
    const pending = new Map<string, EcjCelexVariant>();
    for (const line of lines) {
      if (line.length === 0) {
        continue;
      }
      const record: unknown = JSON.parse(line);
      const { type } = v.parse(recordType, record);
      if (type !== "intent" && type !== "settled") {
        continue;
      }
      const { variant } = v.parse(attemptRecord, record);
      const key = listingIdentityKey(ecjListingIdentity(variant));
      if (key === null) {
        throw new MaintenanceJournalError({
          message: "Invalid journal identity",
        });
      }
      if (type === "intent") {
        pending.set(key, variant);
      } else {
        pending.delete(key);
      }
    }
    if (pending.size > maxVariants) {
      throw new MaintenanceJournalError({
        message: "Unsettled intents exceed the recovery variant cap",
      });
    }
    signal.throwIfAborted();
    if (completeLength !== stat.size) {
      await file.truncate(completeLength);
      await file.sync();
    }
    let position = completeLength;
    for (const variant of pending.values()) {
      signal.throwIfAborted();
      const outcome = await settle(variant, readHeld);
      const record = Buffer.from(
        `${JSON.stringify({ type: "settled", variant, outcome, recovered: true })}\n`,
      );
      const { bytesWritten } = await file.write(
        record,
        0,
        record.length,
        position,
      );
      if (bytesWritten !== record.length) {
        throw new MaintenanceJournalError({
          message: "Incomplete journal settlement append",
        });
      }
      await file.sync();
      position += bytesWritten;
    }
    return { type: "journal-recovered", settled: pending.size, requests: 0 };
  } finally {
    await file.close();
  }
};
