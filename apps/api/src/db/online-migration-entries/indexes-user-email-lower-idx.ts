import type { OnlineMigrationEntry } from "../online-migration-entry";

const INTRODUCED_BY = "20261209235717_user_email_lower_index";

/** Account lookups by address compare lower(email): `emailColumnMatches`. */
export default {
  id: "indexes-user-email-lower-idx",
  introducedBy: INTRODUCED_BY,
  lifecycle: "pending",
  type: "indexes",
  values: [
    {
      createSql:
        'CREATE INDEX CONCURRENTLY "user_email_lower_idx" ON public."user" USING btree (lower("email"))',
      definitionBody: 'ON public."user" USING btree (lower(email))',
      introducedBy: INTRODUCED_BY,
      isUnique: false,
      name: "user_email_lower_idx",
      tableName: "user",
    },
  ],
} satisfies OnlineMigrationEntry;
