import * as p from "drizzle-orm/pg-core";

import { caseLawIngestionOnlyPolicies, sql } from "./common";

export const CASE_LAW_VISIBILITY_REVISION_ID = 1;

/** Global fence for case-law payload reads after a decision stops being visible. */
export const caseLawVisibilityRevision = p.pgTable(
  "case_law_visibility_revision",
  {
    id: p.smallint().primaryKey(),
    revision: p.bigint({ mode: "bigint" }).default(0n).notNull(),
  },
  (t) => [
    p.check(
      "case_law_visibility_revision_singleton",
      sql`${t.id} = ${CASE_LAW_VISIBILITY_REVISION_ID}`,
    ),
    p.check(
      "case_law_visibility_revision_nonnegative",
      sql`${t.revision} >= 0`,
    ),
    p.pgPolicy("case_law_visibility_revision_owner_access", {
      for: "all",
      to: "public",
      using: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.case_law_visibility_revision'::regclass)`,
      withCheck: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.case_law_visibility_revision'::regclass)`,
    }),
    ...caseLawIngestionOnlyPolicies(),
  ],
);
