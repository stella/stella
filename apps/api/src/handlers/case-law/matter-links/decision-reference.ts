import { sql } from "drizzle-orm";
import type { SQL, SQLWrapper } from "drizzle-orm";

/**
 * Whether any matter, in any tenant, links the decision.
 *
 * A link and its note are the user's, so a decision row whose removal would
 * take them is refused instead (the key restricts the delete as well). The
 * removal runs outside every tenant, where the workspace policies show no
 * link, so this read deliberately goes through the table owner: the
 * `case_law_decision_matter_link_exists` function, granted to the ingestion
 * role only, answers one boolean and names no matter.
 */
export const decisionMatterLinkExistsSql = (
  decisionId: SQLWrapper,
): SQL<boolean> =>
  sql<boolean>`public.case_law_decision_matter_link_exists(${decisionId})`;
