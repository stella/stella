import { sql } from "drizzle-orm";
import type { SQLWrapper } from "drizzle-orm";

/**
 * A read of the published view, planned as it runs once the view selects on
 * the typed `published` column: a common table expression of the view's name
 * takes its place, and `NOT MATERIALIZED` has the planner expand it as it
 * expands the view. The reader role holds no grant on the table's own column,
 * so these plan as the owner. When the view selects on `published` itself,
 * the reads' own contracts hold these plans and the wrapped ones go.
 */
export const onPublishedFlag = (query: SQLWrapper): SQLWrapper => sql`
  WITH case_law_published_decisions AS NOT MATERIALIZED (
    SELECT decision.* FROM case_law_decisions decision WHERE decision.published
  )
  SELECT read.* FROM (${query.getSQL()}) AS read
`;
