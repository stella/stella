import type { RequiredMigrationIndex } from "../lib/db/required-migration-index";
import type {
  OnlineConstraintValidation,
  OnlineIndexDeclaration,
} from "./online-ddl";
import type {
  OnlineMaintenanceUnit,
  OnlineRepair,
  OnlineStepIntroduction,
} from "./online-migration-connection";
import type * as registeredEntries from "./online-migration-entries.gen";

export type OnlineIndex = OnlineIndexDeclaration & {
  introducedBy: OnlineStepIntroduction;
};
export type OnlineIndexCutover = {
  introducedBy: string;
  final: RequiredMigrationIndex & { introducedBy: OnlineStepIntroduction };
  legacy: RequiredMigrationIndex;
  staged: OnlineIndex;
};
/**
 * An index the online phase drops: once its replacements are ready, or, with
 * no replacement, because nothing reads it any more. A retirement without a
 * replacement names its table and states the evidence that no reader needs
 * the index (callers searched, and no query-plan contract scans it).
 */
export type OnlineIndexReplacement =
  | {
      introducedBy: OnlineStepIntroduction;
      legacyName: string;
      replacementNames: readonly string[];
      tableName?: never;
    }
  | {
      introducedBy: OnlineStepIntroduction;
      legacyName: string;
      replacementNames: readonly [];
      tableName: string;
      unread: string;
    };

/**
 * Whether a release still owes this entry's online work. `finalized` work
 * shipped in a promoted release and every database is expected to hold it;
 * `pending` work is newer and may still be building after a rollout.
 * `scripts/check-online-migration-lifecycle.ts` lets an entry be finalized only
 * once the promoted release carries it unchanged.
 */
export const ONLINE_LIFECYCLE = {
  pending: "pending",
  finalized: "finalized",
} as const;
export type OnlineLifecycle =
  (typeof ONLINE_LIFECYCLE)[keyof typeof ONLINE_LIFECYCLE];

/**
 * Where an entry runs within its phase. Entries that shipped with a
 * hand-picked integer keep it (`revision`, frozen in
 * `scripts/online-migration-legacy-revisions.json`); every later entry names
 * the drizzle migration that introduced it (`introducedBy`, its folder name)
 * and runs after all of them, in migration folder order, ties broken by id.
 * The restamp tool stamps a new migration after main's and moves this
 * reference with it, so no number is picked by hand.
 */
type OnlineEntryOrder =
  | { revision: number; introducedBy?: never }
  | { introducedBy: string; revision?: never };

/** A registered repair entry, by its export in the generated index. */
export type OnlineRepairEntryName = Extract<
  keyof typeof registeredEntries,
  `repairs_${string}`
>;

/** Ids and order remain stable once an entry ships. */
export type OnlineMigrationEntry = {
  id: string;
  lifecycle: OnlineLifecycle;
} & (
  | (OnlineEntryOrder &
      (
        | {
            type: "indexes";
            values: readonly OnlineIndex[];
            /**
             * The repair whose rows these indexes need, such as one that
             * settles repeated values before a unique index. It completes
             * before they build, whichever releases a database skipped. It
             * belongs to an earlier migration, so it needs none of them.
             */
            requiredRepair?: OnlineRepairEntryName;
          }
        | { type: "cutovers"; values: readonly OnlineIndexCutover[] }
        | { type: "replacements"; values: readonly OnlineIndexReplacement[] }
        | { type: "repairs"; values: readonly OnlineRepair[] }
        | { type: "constraints"; values: readonly OnlineConstraintValidation[] }
      ))
  // No rollout runs maintenance, so its age has to be readable: it always
  // names the migration that introduced it.
  | {
      type: "maintenance";
      introducedBy: string;
      revision?: never;
      values: readonly OnlineMaintenanceUnit[];
    }
);
