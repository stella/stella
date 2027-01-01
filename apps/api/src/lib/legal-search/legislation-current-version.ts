import { sql } from "drizzle-orm";

import { legislationDocuments } from "@/api/db/schema";
import {
  isVersionOfWorkAt,
  legalDayAt,
  legislationStatusToday,
  legislationVersionRef,
  legislationVersionRow,
} from "@/api/lib/legal-search/legislation-validity-window";

/**
 * The version each Work's present-day reads show, over `legislation_documents`
 * itself. The listing, the shelf and search's one-hit-per-act collapse all
 * read this one definition, so they cannot disagree about which version of an
 * act is the current one.
 */
export const isCurrentVersionOfWork = isVersionOfWorkAt(
  legislationVersionRow(legislationDocuments),
  legalDayAt(legislationDocuments.country),
);

/**
 * `legislationStatusToday` over `legislation_documents` itself: the status
 * every read shows and filters on, never the stored column.
 */
export const legislationDocumentStatusToday = legislationStatusToday(
  legislationVersionRef(legislationDocuments),
);

/**
 * The day `legislationDocumentStatusToday` answers for, in the law's own
 * country. A reader that tells "to come" from "ended" compares a window with
 * this day, never with its own clock.
 */
export const legislationDocumentStatusDay = sql<string>`${legalDayAt(legislationDocuments.country)}::text`;
