import { sql } from "drizzle-orm";
import * as p from "drizzle-orm/pg-core";

import { caseLawIngestionOnlyPolicies, timestamptz } from "./common";

/**
 * Corpus packs whose removal has started and is not yet known to be over.
 *
 * A delete request can be applied after its sender gave up on it, so an
 * address stays held from before the first request until no request can still
 * land and the object is confirmed absent. While a row exists, no writer may
 * upload to the address or point a row at it. `corpus-address-holds.ts` owns
 * the protocol.
 *
 * Packs only: writers ask about the packs they use, not about standalone
 * objects. No foreign key: the address names an object, not a row.
 */
export const corpusAddressHolds = p.pgTable(
  "corpus_address_holds",
  {
    /** The pack's key. */
    address: p.varchar({ length: 512 }).primaryKey(),
    /** Set before the latest delete request is sent. */
    attemptedAt: timestamptz("attempted_at").notNull(),
    createdAt: timestamptz("created_at").defaultNow().notNull(),
  },
  (t) => [
    p.check(
      "corpus_address_holds_address_is_pack",
      // The whole key, as `packKeyForMembers` builds it.
      sql`${t.address} ~ '^legal-corpus/packs/jurisdiction=[^/]+/[0-9a-f]{64}[.]stlpack$'`,
    ),
    ...caseLawIngestionOnlyPolicies(),
  ],
);
