/**
 * The addresses a saved record may name, read on the public corpus's own
 * connection, for tenant code that holds no public-read transaction.
 *
 * Apart from the gate (`public-subject.ts`), which only ever takes a
 * transaction: code that names decisions without reading them, such as the
 * migration entries, loads the gate and must not need a database for it.
 */
import type { SafeId } from "@/api/lib/branded-types";
import { caseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import type { CaseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import {
  savedAddressesOpenedBy,
  savedAddressesOpenedByEach,
} from "@/api/lib/case-law/public-subject";
import type { SavedDecisionAddresses } from "@/api/lib/case-law/saved-decision-addresses";

/**
 * `savedAddressesOpenedByEach` in one snapshot of the public corpus, for a
 * tenant write that dedupes saved rows by the decision they open.
 */
export const readSavedAddressesOpenedByEach = async (
  requestedIds: readonly SafeId<"caseLawDecision">[],
  caseLawDb: CaseLawPublicReadDb = caseLawPublicReadDb,
): Promise<ReadonlyMap<SafeId<"caseLawDecision">, SavedDecisionAddresses>> =>
  requestedIds.length === 0
    ? new Map()
    : await caseLawDb(
        async (tx) => await savedAddressesOpenedByEach(tx, requestedIds),
        { isolation: "repeatable-read" },
      );

/**
 * `savedAddressesOpenedBy` in one snapshot of the public corpus: what a
 * tenant read of saved records filters by. The corpus reader is injectable
 * so a test reads its own database.
 */
export const readSavedAddressesOpenedBy = async (
  requestedId: SafeId<"caseLawDecision">,
  caseLawDb: CaseLawPublicReadDb = caseLawPublicReadDb,
): Promise<SavedDecisionAddresses> =>
  await caseLawDb(async (tx) => await savedAddressesOpenedBy(tx, requestedId), {
    isolation: "repeatable-read",
  });

/** A reader of the addresses an id opens, as tenant reads take it. */
export type SavedAddressesReader = (
  requestedId: SafeId<"caseLawDecision">,
) => Promise<SavedDecisionAddresses>;
