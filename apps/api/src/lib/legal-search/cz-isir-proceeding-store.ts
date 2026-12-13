import { and, eq, sql } from "drizzle-orm";
import * as v from "valibot";

import type {
  PublisherProceedingKey,
  PublisherProceedingStrikeOff,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { ConcurrentModificationError } from "@stll/errors/concurrent-modification-error";
import { CZ_ISIR_METADATA_KEY } from "@stll/legal-ast/cz-isir-decision";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { caseLawIsirStruckOffProceedings as fence } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import {
  lockCaseLawProceedingWriter,
  lockCaseLawSourceIngestionLease,
} from "@/api/lib/db/aggregate-lock";
import { fenceTransactions } from "@/api/lib/db/fenced-transaction";
import { recordSystemAudit } from "@/api/lib/system-audit/record";

const proceedingSchema = v.object({
  fileMark: v.string(),
  courtCode: v.nullable(v.string()),
});

export const czIsirProceedingFromMetadata = (
  metadata: Readonly<Record<string, unknown>>,
): PublisherProceedingKey | null => {
  const parsed = v.safeParse(proceedingSchema, metadata[CZ_ISIR_METADATA_KEY]);
  return parsed.success ? parsed.output : null;
};

export type KeyedIsirStrikeOff = PublisherProceedingStrikeOff & {
  courtCode: string;
};

export const isKeyedIsirStrikeOff = (
  strikeOff: PublisherProceedingStrikeOff,
): strikeOff is KeyedIsirStrikeOff =>
  strikeOff.courtCode !== null &&
  /^[A-Z0-9]{2,64}$/u.test(strikeOff.courtCode) &&
  /^INS \d{1,20}\/\d{4}$/u.test(strikeOff.fileMark);

/** Record the exact key before erasure so a later crawl or retry cannot reopen it. */
export const rememberIsirStrikeOffs = async ({
  scopedDb,
  sourceId,
  leaseToken,
  strikeOffs,
}: {
  scopedDb: ScopedDb;
  sourceId: SafeId<"caseLawSource">;
  leaseToken: SafeId<"caseLawSourceIngestionLease">;
  strikeOffs: readonly KeyedIsirStrikeOff[];
}): Promise<void> =>
  await scopedDb(async (tx) => {
    if (
      !(await lockCaseLawSourceIngestionLease({ tx, sourceId, leaseToken }))
    ) {
      await Promise.reject(
        new ConcurrentModificationError({
          message: "ISIR strike-off no longer owns the source lease",
        }),
      );
      return;
    }
    const inserted = await tx
      .insert(fence)
      .values(strikeOffs.map((key) => ({ ...key, sourceId })))
      .onConflictDoNothing()
      .returning({ actionId: fence.actionId });
    await recordSystemAudit(tx, "system:case-law-isir-strike-off", {
      subject: createSafeId<"systemScriptRun">(),
      counts: {
        fencedProceedings: inserted.length,
        removedEvidence: 0,
        withdrawnAliases: 0,
        withdrawnIdentities: 0,
      },
    });
  });

type ProceedingLookup = {
  scopedDb: ScopedDb;
  sourceId: SafeId<"caseLawSource">;
  proceedings: readonly PublisherProceedingKey[];
};

/** Hold the shared side of the source lock taken when remembering a strike-off. */
export const isirProceedingWriteDb = (
  scopedDb: ScopedDb,
  sourceId: SafeId<"caseLawSource">,
  proceeding: PublisherProceedingKey | null,
): ScopedDb =>
  proceeding === null
    ? scopedDb
    : fenceTransactions({
        open: scopedDb,
        enter: async (tx) => {
          await lockCaseLawProceedingWriter(tx, sourceId);
        },
      });

export const isIsirProceedingStruckOffTx = async (
  tx: Transaction,
  sourceId: SafeId<"caseLawSource">,
  proceeding: PublisherProceedingKey | null,
): Promise<boolean> => {
  if (proceeding === null) {
    return false;
  }
  const rows = await tx
    .select({ fileMark: fence.fileMark })
    .from(fence)
    .where(
      and(
        eq(fence.sourceId, sourceId),
        eq(fence.fileMark, proceeding.fileMark),
        proceeding.courtCode === null
          ? undefined
          : eq(fence.courtCode, proceeding.courtCode),
      ),
    )
    .limit(1);
  return rows.length > 0;
};

const ISIR_PROCEEDING_WITHDRAWN = new Error("ISIR proceeding withdrawn");

export const isIsirProceedingWithdrawal = (cause: unknown): boolean =>
  cause === ISIR_PROCEEDING_WITHDRAWN;

export const requireActiveIsirProceedingTx = async (
  tx: Transaction,
  sourceId: SafeId<"caseLawSource">,
  proceeding: PublisherProceedingKey,
): Promise<void> => {
  if (await isIsirProceedingStruckOffTx(tx, sourceId, proceeding)) {
    await Promise.reject(ISIR_PROCEEDING_WITHDRAWN);
  }
};

/** Abort the generic row writer before its first row, holding the source lock. */
export const activeIsirProceedingWriteDb = (
  scopedDb: ScopedDb,
  sourceId: SafeId<"caseLawSource">,
  proceeding: PublisherProceedingKey | null,
): ScopedDb => {
  if (proceeding === null) {
    return scopedDb;
  }
  return fenceTransactions({
    open: isirProceedingWriteDb(scopedDb, sourceId, proceeding),
    enter: async (tx) => {
      await requireActiveIsirProceedingTx(tx, sourceId, proceeding);
    },
  });
};

/** Unknown court data may hold a read back; it cannot authorize an erasure. */
export const readIsirStruckOffProceedings = async ({
  scopedDb,
  sourceId,
  proceedings,
}: ProceedingLookup) =>
  proceedings.length === 0
    ? []
    : await scopedDb(async (tx) => {
        const listed = sql`jsonb_to_recordset(${JSON.stringify(proceedings)}::text::jsonb)
      AS listed("fileMark" text, "courtCode" text)`;
        const strikeOff = tx
          .select({ courtCode: fence.courtCode, fileMark: fence.fileMark })
          .from(fence)
          .where(
            and(
              eq(fence.sourceId, sourceId),
              eq(fence.fileMark, sql`listed."fileMark"`),
              sql`(listed."courtCode" IS NULL OR listed."courtCode" = ${fence.courtCode})`,
            ),
          )
          .limit(1)
          .as("strike_off");
        return await tx
          .selectDistinct({
            courtCode: strikeOff.courtCode,
            fileMark: strikeOff.fileMark,
          })
          .from(listed)
          .innerJoinLateral(strikeOff, sql`true`);
      });

export const isIsirProceedingStruckOff = async ({
  scopedDb,
  sourceId,
  proceeding,
}: Omit<ProceedingLookup, "proceedings"> & {
  proceeding: PublisherProceedingKey;
}) =>
  await scopedDb(
    async (tx) => await isIsirProceedingStruckOffTx(tx, sourceId, proceeding),
  );
