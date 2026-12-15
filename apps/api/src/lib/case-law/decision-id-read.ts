// parser-output-unchanged: [case-law-citations] conditions for public reads by decision id; citation extraction calls nothing here.
/**
 * The conditions a read by decision id states.
 *
 * A row absorbed into another decision keeps its id, and reading that id
 * must open the decision the row went into (`resolveDecisionIds`). So a read
 * by id takes a `ResolvedDecisionId`, or a column or subquery of the
 * statement itself, never an id as a request, a saved record or a tool call
 * named it: an id the program holds is a string, which no `SQLWrapper`
 * parameter takes. These, and the stored-row condition of a tenant
 * transaction (`stored-decision-id-read.ts`), are the only by-id conditions the
 * API states on the published decisions; `scripts/decision-id-read-guard.ts`
 * refuses any other, and names the modules that act on a stored row itself.
 */
import { eq, inArray, sql } from "drizzle-orm";
import type { Column, SQL, SQLWrapper } from "drizzle-orm";

import { publishedCaseLawDecisions } from "@/api/db/schema";
import { decisionIdOf } from "@/api/lib/case-law/public-subject";
import type { ResolvedDecisionId } from "@/api/lib/case-law/public-subject";

/** A statement's own alias of the published decisions, where it has one. */
type PublishedDecisions = { readonly id: Column };

/** The published decision one resolved id names. */
export const publishedDecisionIs = (
  id: ResolvedDecisionId,
  decisions: PublishedDecisions = publishedCaseLawDecisions,
): SQL => eq(decisions.id, decisionIdOf(id));

/** The published decisions resolved ids name. */
export const publishedDecisionAmong = (
  ids: readonly ResolvedDecisionId[],
  decisions: PublishedDecisions = publishedCaseLawDecisions,
): SQL => inArray(decisions.id, ids.map(decisionIdOf));

/** The published decision a column of the enclosing statement names. */
export const publishedDecisionAt = (
  decisionId: SQLWrapper,
  decisions: PublishedDecisions = publishedCaseLawDecisions,
): SQL => eq(decisions.id, decisionId);

/** The published decisions a subquery selects. */
export const publishedDecisionWithin = (selectedIds: SQLWrapper): SQL =>
  inArray(publishedCaseLawDecisions.id, selectedIds);

/**
 * The published decisions a subquery selects, its ids computed first as one
 * array: the decisions are then read by primary key, never joined against
 * the subquery's table.
 */
export const publishedDecisionWithinArray = (selectedIds: SQLWrapper): SQL =>
  sql`${publishedCaseLawDecisions.id} = ANY(ARRAY(${selectedIds}))`;
