import type { SQL, SQLWrapper } from "drizzle-orm";
import { sql } from "drizzle-orm";

/** The address grammar of `parseCorpusLocation`, capturing the pack's key. */
const PACK_KEY_IN_POINTER = "'^pack:(.+)@[0-9]+[+][0-9]+#[0-9a-f]{64}$'";

/**
 * The pack a stored pointer reaches into: NULL for a standalone object and for
 * no pointer. The expression the `legislation_documents_*_pack_idx` indexes are
 * built on, so asking which rows point into a pack seeks them.
 */
export const packKeyOfPointerSql = (pointer: SQLWrapper): SQL<string | null> =>
  sql<
    string | null
  >`substring(${pointer} from ${sql.raw(PACK_KEY_IN_POINTER)})`;
