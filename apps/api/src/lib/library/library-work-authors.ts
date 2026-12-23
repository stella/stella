import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import { libraryWorks } from "@/api/db/schema";

/**
 * The people of a book as one text the list search reads. The search knows no
 * more of how they are stored.
 */
export const libraryWorkAuthorsText = (): SQL<string> =>
  sql<string>`(SELECT string_agg(author, ' ') FROM jsonb_array_elements_text(${libraryWorks.authors}) author)`;
