/**
 * A member's learned dictation fixes as the server keeps them: one
 * encrypted row per member and organization. Devices send the changes they
 * made (`@stll/transcript/learned-fixes`); the server applies them with the
 * same code the devices use offline and answers with the result, which every
 * device then adopts. A write replaces the row only at the revision it read,
 * so concurrent syncs apply their changes in turn.
 */
import { panic } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import {
  DICTATION_LEARNED_FIX_LIMITS,
  DICTATION_LEARNED_FIX_STATUSES,
  DICTATION_LEARNED_FIX_SWITCHES,
  type DictationLearnedFixChanges,
  type DictationLearnedFixes,
  type DictationLearnedFixesClearQuery,
  dictationLearnedFixSchema,
} from "@stll/api-contract/dictation-learned-fixes";
import {
  DEFAULT_SYNCED_DICTATION_PREFERENCES,
  dictationPreferencesSchema,
  type SyncedDictationPreferences,
} from "@stll/api-contract/dictation-preferences";
import { Temporal } from "@stll/time";
import {
  LEARNED_FIX_LIMIT,
  LEARNED_FIX_STATUSES,
  LEARNED_FIX_SWITCHES,
} from "@stll/transcript/learned-fixes";

import { dictationLearnedFixes } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { decryptContent, encryptContent } from "@/api/lib/content-encryption";
import { withDeviceChanges } from "@/api/lib/dictation/learned-fixes-sync";

// The wire contract and the rules that apply its changes name the same
// statuses, switches and limit.
DICTATION_LEARNED_FIX_STATUSES satisfies typeof LEARNED_FIX_STATUSES;
LEARNED_FIX_STATUSES satisfies typeof DICTATION_LEARNED_FIX_STATUSES;
DICTATION_LEARNED_FIX_SWITCHES satisfies typeof LEARNED_FIX_SWITCHES;
LEARNED_FIX_SWITCHES satisfies typeof DICTATION_LEARNED_FIX_SWITCHES;
DICTATION_LEARNED_FIX_LIMITS.fixes satisfies typeof LEARNED_FIX_LIMIT;
LEARNED_FIX_LIMIT satisfies typeof DICTATION_LEARNED_FIX_LIMITS.fixes;

export type LearnedFixOwner = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
};

/** Concurrent writes a change waits out before it gives up. */
const WRITE_ATTEMPTS = 5;

/**
 * The preferences as stored. During a deploy, and after a rollback, the row
 * may come from a newer release, so a field this one does not know is kept
 * through every rewrite and left out of every answer.
 */
const storedPreferencesSchema = v.looseObject(
  dictationPreferencesSchema.entries,
);

type StoredDictationPreferences = v.InferOutput<typeof storedPreferencesSchema>;

/**
 * What the encrypted column holds. It keeps a newer release's fields like the
 * preferences do, except on a fix: fixes are sent as they are stored, and
 * clients read them strictly.
 */
const storedSchema = v.looseObject({
  fixes: v.array(dictationLearnedFixSchema),
  /** Each device's highest change number applied in this generation. */
  devices: v.array(
    v.looseObject({
      device: v.string(),
      seq: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
    }),
  ),
  /** Portable dictation preferences synced across the member's devices. */
  preferences: v.optional(storedPreferencesSchema),
});

type Stored = v.InferOutput<typeof storedSchema>;

type Row = { generation: number; revision: number; stored: Stored };

const EMPTY: Stored = { fixes: [], devices: [] };

/** The preferences as sent: the fields clients know, and no other. */
const toExternalSyncedPreferences = ({
  modelId,
  cleanup,
  style,
  translateTo,
  citations,
  cleanupInstructions,
  cleanupModel,
  updatedAt,
}: StoredDictationPreferences): SyncedDictationPreferences => ({
  modelId,
  cleanup,
  style,
  translateTo,
  citations,
  cleanupInstructions,
  cleanupModel,
  updatedAt,
});

/** The member's row: the primary key, so at most one. */
const ownedBy = (owner: LearnedFixOwner) =>
  and(
    eq(dictationLearnedFixes.organizationId, owner.organizationId),
    eq(dictationLearnedFixes.userId, owner.userId),
  );

/** The encrypted column, read back. */
const decrypted = async (
  organizationId: SafeId<"organization">,
  { ciphertext, iv }: { ciphertext: Buffer; iv: Buffer },
): Promise<Stored> => {
  const plaintext = await decryptContent(organizationId, ciphertext, iv);
  const parsed = v.safeParse(storedSchema, JSON.parse(plaintext));
  if (!parsed.success) {
    // Only this module writes the column; a row it cannot read is a bug.
    return panic("Stored learned dictation fixes do not match their schema");
  }
  return parsed.output;
};

const readRow = async (
  tx: Transaction,
  owner: LearnedFixOwner,
): Promise<Row | null> => {
  const [row] = await tx
    .select({
      generation: dictationLearnedFixes.generation,
      revision: dictationLearnedFixes.revision,
      ciphertext: dictationLearnedFixes.ciphertext,
      iv: dictationLearnedFixes.iv,
    })
    .from(dictationLearnedFixes)
    .where(ownedBy(owner));
  if (row === undefined) {
    return null;
  }
  return {
    generation: row.generation,
    revision: row.revision,
    stored: await decrypted(owner.organizationId, row),
  };
};

/**
 * Writes `next` over the row read at `read` (none: a new row). False when
 * another write got there first, and the caller reads again.
 */
const writeRow = async (
  tx: Transaction,
  owner: LearnedFixOwner,
  {
    read,
    generation,
    next,
  }: { read: Row | null; generation: number; next: Stored },
): Promise<boolean> => {
  const { ciphertext, iv } = await encryptContent(
    owner.organizationId,
    JSON.stringify(next),
  );
  if (read === null) {
    // audit: skip - the member's own dictation spellings, synced between their devices
    const inserted = await tx
      .insert(dictationLearnedFixes)
      .values({ ...owner, generation, revision: 0, ciphertext, iv })
      .onConflictDoNothing()
      .returning({ revision: dictationLearnedFixes.revision });
    return inserted.length > 0;
  }
  // audit: skip - the member's own dictation spellings, synced between their devices
  const updated = await tx
    .update(dictationLearnedFixes)
    .set({
      generation,
      revision: read.revision + 1,
      ciphertext,
      iv,
      updatedAt: new Date(),
    })
    .where(
      and(ownedBy(owner), eq(dictationLearnedFixes.revision, read.revision)),
    )
    .returning({ revision: dictationLearnedFixes.revision });
  return updated.length > 0;
};

const snapshot = (
  generation: number,
  { fixes }: Stored,
): DictationLearnedFixes => ({ generation, fixes });

/** Reads, changes and writes the row until no other write came between. */
const rewriteRow = async (
  tx: Transaction,
  owner: LearnedFixOwner,
  change: (read: Row | null) => { generation: number; next: Stored } | null,
): Promise<{ generation: number; stored: Stored }> => {
  for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt += 1) {
    // db-await-in-loop: a bounded retry that rereads only after a lost race
    const read = await readRow(tx, owner);
    const changed = change(read);
    if (changed === null) {
      return {
        generation: read?.generation ?? 0,
        stored: read?.stored ?? EMPTY,
      };
    }
    // db-await-in-loop: a bounded retry; one write per attempt, in order
    if (await writeRow(tx, owner, { read, ...changed })) {
      return { generation: changed.generation, stored: changed.next };
    }
  }
  return panic("Learned dictation fixes kept changing under one write");
};

const rewrite = async (
  tx: Transaction,
  owner: LearnedFixOwner,
  change: (read: Row | null) => { generation: number; next: Stored } | null,
): Promise<DictationLearnedFixes> => {
  const { generation, stored } = await rewriteRow(tx, owner, change);
  return snapshot(generation, stored);
};

/** The member's fixes; none yet is generation 0 with no fixes. */
export const readLearnedFixes = async (
  tx: Transaction,
  owner: LearnedFixOwner,
): Promise<DictationLearnedFixes> => {
  const row = await readRow(tx, owner);
  return snapshot(row?.generation ?? 0, row?.stored ?? EMPTY);
};

/**
 * Applies a device's changes in number order and answers with the result.
 * Changes made in an older generation (before the member deleted everything
 * stella learned) and changes at or below the device's highest applied
 * number are skipped, so a retry is applied once however late it comes.
 */
export const changeLearnedFixes = async (
  tx: Transaction,
  owner: LearnedFixOwner,
  { generation, device, changes }: DictationLearnedFixChanges,
): Promise<DictationLearnedFixes> =>
  await rewrite(tx, owner, (read) => {
    if (generation !== (read?.generation ?? 0)) {
      return null;
    }
    const base = read?.stored ?? EMPTY;
    const next = withDeviceChanges(base, device, changes);
    if (next === null) {
      return null;
    }
    return {
      generation,
      next: { ...base, ...next },
    };
  });

/**
 * Deletes everything stella learned for the member, on every device, when
 * `generation` is still the current one. A repeat of a deletion already made,
 * or one another device's deletion overtook, changes nothing, so it cannot
 * take what was learned after it. Only the preferences stay: a field this
 * release does not know may hold something learned, so it goes too.
 */
export const clearLearnedFixes = async (
  tx: Transaction,
  owner: LearnedFixOwner,
  { generation }: DictationLearnedFixesClearQuery,
): Promise<DictationLearnedFixes> =>
  await rewrite(tx, owner, (read) =>
    generation === (read?.generation ?? 0)
      ? {
          generation: generation + 1,
          next:
            read?.stored.preferences !== undefined
              ? { ...EMPTY, preferences: read.stored.preferences }
              : EMPTY,
        }
      : null,
  );

/** The member's synced dictation preferences, or defaults before any write. */
export const readSyncedDictationPreferences = async (
  tx: Transaction,
  owner: LearnedFixOwner,
): Promise<SyncedDictationPreferences> => {
  const row = await readRow(tx, owner);
  return row?.stored.preferences !== undefined
    ? toExternalSyncedPreferences(row.stored.preferences)
    : DEFAULT_SYNCED_DICTATION_PREFERENCES;
};

const MAX_PREFERENCES_CLOCK_SKEW_MS = 60_000;

/**
 * Stores synced dictation preferences when `incoming.updatedAt` (clamped to
 * server time plus a small skew allowance) is at least as recent as the stored
 * copy, returning the winning preferences.
 */
export const writeSyncedDictationPreferences = async (
  tx: Transaction,
  owner: LearnedFixOwner,
  incoming: SyncedDictationPreferences,
): Promise<SyncedDictationPreferences> => {
  const maxAllowed =
    Temporal.Now.instant().epochMilliseconds + MAX_PREFERENCES_CLOCK_SKEW_MS;
  const bounded: SyncedDictationPreferences = {
    ...incoming,
    updatedAt: Math.min(incoming.updatedAt, maxAllowed),
  };
  const { stored } = await rewriteRow(tx, owner, (read) => {
    const existing = read?.stored.preferences;
    if (existing !== undefined && bounded.updatedAt < existing.updatedAt) {
      return null;
    }
    const base = read?.stored ?? EMPTY;
    return {
      generation: read?.generation ?? 0,
      next: { ...base, preferences: { ...existing, ...bounded } },
    };
  });
  return stored.preferences !== undefined
    ? toExternalSyncedPreferences(stored.preferences)
    : DEFAULT_SYNCED_DICTATION_PREFERENCES;
};

/** A member's row as their account export holds it: the fixes, readable. */
export const toLearnedFixesAccountExport = async (
  organizationId: SafeId<"organization">,
  row: typeof dictationLearnedFixes.$inferSelect,
): Promise<DictationLearnedFixes & { updatedAt: string }> => ({
  ...snapshot(row.generation, await decrypted(organizationId, row)),
  updatedAt: row.updatedAt.toISOString(),
});
