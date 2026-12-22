import type { ScopedDb } from "@/api/db/safe-db-types";
import type { Transaction } from "@/api/db/types";
import type { ExistingDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision-identity";
import type { WithdrawalEnd } from "@/api/handlers/case-law/ingestion/pipeline/types";
import { storedCorpusWrite } from "@/api/lib/legal-search/corpus-storage";
import type { WriteCorpusResult } from "@/api/lib/legal-search/corpus-storage";
import {
  packedAddresses,
  readCorpusCopyServiceTx,
} from "@/api/lib/legal-search/corpus-tombstones";
import { logger } from "@/api/lib/observability/logger";

/** What a stored row proves of the document copy its pointers name. */
export type StoredCorpusCopy =
  /** The row names no complete copy. */
  | { type: "none" }
  /** A write of the same document may leave the pointers as they are. */
  | { type: "confirmed"; written: WriteCorpusResult }
  /** A write of the same document has to store it again. */
  | { type: "unproven" };

/**
 * A withdrawn row keeps its pointers through every write but its owner's end:
 * they say what the withdrawal has left to remove.
 */
const withdrawalKeepsPointers = (withdrawn: boolean, end: WithdrawalEnd) =>
  withdrawn && end.type === "none";

type ReadStoredCorpusCopyOptions = {
  existing: ExistingDecision;
  withdrawalEnd: WithdrawalEnd;
  scopedDb: ScopedDb;
};

/**
 * Whether a write may keep the copy a row names. A copy with a member readers
 * refuse is never kept. A write that ends the row's withdrawal has less proof:
 * a withdrawal holds a row's objects when it empties the row, but rows were
 * also withdrawn when it deleted or denied the copies first and could stop in
 * between. Only a still-referenced pack member can be kept.
 * Standalone objects have to be stored again. A write that moves the pointers of a
 * withdrawn row gives up what they named in the same commit
 * (`giveUpWithdrawnCorpusCopyTx`).
 *
 * The answer can be out of date by the time the write commits, so the row
 * write asks again under the row lock (`keptCorpusCopyRefusedTx`).
 */
export const readStoredCorpusCopy = async ({
  existing,
  withdrawalEnd,
  scopedDb,
}: ReadStoredCorpusCopyOptions): Promise<StoredCorpusCopy> => {
  const written = storedCorpusWrite(existing);
  if (written === null) {
    return { type: "none" };
  }
  if (
    withdrawalKeepsPointers(existing.textWithdrawnToken !== null, withdrawalEnd)
  ) {
    return { type: "confirmed", written };
  }
  const addresses = [written.textKey, written.sectionsKey, written.astKey];
  const packed = packedAddresses(addresses);
  if (withdrawalEnd.type === "own-mark" && packed.length < addresses.length) {
    return { type: "unproven" };
  }
  if (packed.length === 0) {
    return { type: "confirmed", written };
  }
  const service = await scopedDb(
    async (tx) =>
      await readCorpusCopyServiceTx(tx, written, {
        type: "stored",
        decisionId: existing.id,
      }),
  );
  if (service.type === "served") {
    return { type: "confirmed", written };
  }
  logger.warn("case_law.ingestion.stored_copy_refused", {
    decisionId: existing.id,
    refusedMembers: service.refused.size,
  });
  return { type: "unproven" };
};

/**
 * Whether readers refuse the copy this write would keep. Under the decision's
 * row lock, which whoever refuses one holds too, the answer stands until the
 * write commits. A write that moves no pointer may ask without the lock: what
 * it misses, the next write of the document finds.
 */
export const keptCorpusCopyRefusedTx = async (
  tx: Transaction,
  {
    existing,
    withdrawn,
    withdrawalEnd,
  }: {
    existing: ExistingDecision;
    /** Whether the row is withdrawn, as last read in this transaction or before. */
    withdrawn: boolean;
    withdrawalEnd: WithdrawalEnd;
  },
): Promise<boolean> => {
  const written = storedCorpusWrite(existing);
  return (
    written !== null &&
    !withdrawalKeepsPointers(withdrawn, withdrawalEnd) &&
    (
      await readCorpusCopyServiceTx(tx, written, {
        type: "stored",
        decisionId: existing.id,
      })
    ).type === "refused"
  );
};
