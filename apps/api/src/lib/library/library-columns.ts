import { getTableColumns } from "drizzle-orm";

import { libraryEditions, libraryWorks } from "@/api/db/schema";

// The keys exist for indexes; what is stored of a book or an edition is the
// rest.
const { titleKey: _titleKey, ...workColumns } = getTableColumns(libraryWorks);
const { isbnKey: _isbnKey, ...editionColumns } =
  getTableColumns(libraryEditions);

export const LIBRARY_WORK_COLUMNS = workColumns;
export const LIBRARY_EDITION_COLUMNS = editionColumns;
