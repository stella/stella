import { Result } from "better-result";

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
import type { TipWriteOutcome } from "@/api/scripts/eu-ecj-maintenance/tip";

export type Journal = (entry: unknown) => Promise<void>;

type Attempt = {
  variant: EcjCelexVariant;
  pipeline?: TipWriteOutcome | { type: "interrupted"; reason: string };
};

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

/** A pipeline return is diagnostic evidence. The leased reread settles the intent. */
export const withTipAttemptJournal = async <T>({
  journal,
  readHeld,
  ingest,
  work,
}: TipAttemptJournal<T>): Promise<T> => {
  const attempts: Attempt[] = [];
  try {
    return await work(async (variant) => {
      await journal({ type: "intent", variant });
      const attempt: Attempt = { variant };
      attempts.push(attempt);
      const result = await Result.tryPromise(async () => await ingest(variant));
      if (result.isErr()) {
        attempt.pipeline = {
          type: "interrupted",
          reason: errorTag(result.error),
        };
        throw result.error;
      }
      attempt.pipeline = result.value;
    });
  } finally {
    if (attempts.length > 0) {
      const held = await Result.tryPromise(
        async () => await readHeld(attempts.map(({ variant }) => variant)),
      );
      for (const { variant, pipeline } of attempts) {
        const key = listingIdentityKey(ecjListingIdentity(variant));
        const outcome =
          held.isErr() || key === null
            ? {
                type: "unverified",
                reason: held.isErr()
                  ? errorTag(held.error)
                  : "invalid-identity",
              }
            : { type: held.value.has(key) ? "written" : "not-written" };
        await journal({ type: "settled", variant, outcome, pipeline });
      }
    }
  }
};
