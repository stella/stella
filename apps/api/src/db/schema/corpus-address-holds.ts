import { sql } from "drizzle-orm";
import * as p from "drizzle-orm/pg-core";

import { caseLawIngestionOnlyPolicies, timestamptz } from "./common";

/*
 * The two whole keys an object can have, as `packKeyForMembers` and
 * `corpusKeys` build them. Written once for the check below and for the code
 * that asks before it records; both engines read the syntax the same way.
 */
export const CORPUS_PACK_KEY_PATTERN =
  "^legal-corpus/packs/jurisdiction=[^/]+/[0-9a-f]{64}[.]stlpack$";
export const CORPUS_STANDALONE_KEY_PATTERN =
  "^legal-corpus/documents/jurisdiction=[^/]+/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/[0-9a-f]{64}/(text|sections[.]json|ast[.]json)[.]zst$";

/**
 * Corpus objects whose removal has started and is not yet known to be over.
 *
 * A delete request can be applied after its sender gave up on it, so an
 * address stays held from before the first request until no request can still
 * land and the object is confirmed absent. While a row exists, no writer may
 * upload to the address or point a row at it. `corpus-address-holds.ts` owns
 * the protocol.
 *
 * A row is also what is left to do: whoever recorded it may stop, and the
 * removal is still finished from here. No foreign key: the address names an
 * object, not a row.
 */
export const corpusAddressHolds = p.pgTable(
  "corpus_address_holds",
  {
    /** The key of a pack or of a standalone object. */
    address: p.varchar({ length: 512 }).primaryKey(),
    /** Set before the latest delete request is sent. */
    attemptedAt: timestamptz("attempted_at").notNull(),
    createdAt: timestamptz("created_at").defaultNow().notNull(),
  },
  (t) => [
    p.check(
      "corpus_address_holds_address_is_object",
      sql`${t.address} ~ '${sql.raw(CORPUS_PACK_KEY_PATTERN)}' OR ${t.address} ~ '${sql.raw(CORPUS_STANDALONE_KEY_PATTERN)}'`,
    ),
    p.index("corpus_address_holds_attempted_idx").on(t.attemptedAt),
    ...caseLawIngestionOnlyPolicies(),
  ],
);
