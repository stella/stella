import { TaggedError } from "better-result";

/**
 * Why a bulk load stopped before writing what it was about to write. Each
 * names what an operator corrects, or waits for, before running it again;
 * a refused chunk commits neither decisions nor checkpoint progress. Staging
 * can leave uploaded packs and reservations for the cleanup process.
 */
export type BulkLoadRefusal =
  /** The part's claim or shards do not make a loadable part (or shard). */
  | { type: "part-unloadable" }
  /** The source id is not the one source of the shards' adapter. */
  | { type: "source-mismatch" }
  /** The adapter identifies decisions beyond what the pre-check reads. */
  | { type: "identity-unsupported" }
  /** Free storage could not be read fresh; read it again. */
  | {
      type: "storage-unread";
      reason: "request-failed" | "invalid-sample" | "stale-sample";
    }
  /** Free storage is below the margin over what the load projects. */
  | { type: "storage-short"; freeBytes: number; requiredBytes: number }
  /** An active whole generation would take every loaded row. */
  | { type: "whole-generation-upserts"; generations: readonly string[] }
  /** The registry lists a generation this release cannot project. */
  | { type: "generation-unknown" }
  /** A chunk's records break the contract the loader writes under. */
  | { type: "chunk-invalid" }
  /** The ledger holds this shard from another manifest, part or extract. */
  | { type: "ledger-mismatch" }
  /** Another load moved the shard's ledger since this chunk read it. */
  | { type: "ledger-moved" }
  /**
   * A raw envelope cannot ride in its decision's pack: the decision has no
   * document for a pack to hold.
   */
  | { type: "raw-unpackable"; reason: "no-document" }
  /** Some payloads of the chunk did not land in a pack; load it again. */
  | { type: "payloads-unstaged"; decisions: number }
  /**
   * Another writer reserved an upload of some of the chunk's stored decisions;
   * load it again once the last of those leases ends.
   */
  | { type: "upload-held"; decisions: number; forMs: number }
  /** An online write reserved a publisher document the chunk was writing. */
  | { type: "identity-raced"; sourceDocumentIds: readonly string[] }
  /**
   * A decision gave up a slug a chunk row was taking while the chunk ran;
   * the next attempt reads it as retired and skips it.
   */
  | { type: "slug-raced" }
  /** A stored decision changed between its comparison and its replacement. */
  | { type: "stored-moved"; decisions: number }
  /** What the chunk was about to write over could not be saved; try it again. */
  | { type: "prior-unsaved"; decisions: number }
  /** The tables no longer take a saved state as it was. */
  | { type: "prior-refused"; decisions: number }
  /** The store did not answer for a stored document; read it again. */
  | { type: "stored-unread"; decisions: number };

/** Whether the same call can pass later, with nothing corrected first. */
const RERUN_MAY_PASS = {
  "part-unloadable": false,
  "source-mismatch": false,
  "identity-unsupported": false,
  "storage-unread": true,
  "storage-short": true,
  "whole-generation-upserts": true,
  "generation-unknown": false,
  "chunk-invalid": false,
  "ledger-mismatch": false,
  "ledger-moved": true,
  "raw-unpackable": false,
  "payloads-unstaged": true,
  "upload-held": true,
  "identity-raced": true,
  "slug-raced": true,
  "stored-moved": true,
  "prior-unsaved": true,
  "prior-refused": false,
  "stored-unread": true,
} as const satisfies Record<BulkLoadRefusal["type"], boolean>;

export const rerunMayPass = ({ type }: BulkLoadRefusal): boolean =>
  RERUN_MAY_PASS[type];

export class BulkLoadRefusedError extends TaggedError("BulkLoadRefusedError")<{
  message: string;
  refusal: BulkLoadRefusal;
  /** What each failed transfer or read of the chunk raised. */
  failures?: readonly unknown[];
}> {}
