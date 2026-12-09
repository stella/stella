/**
 * Online repair behind migration
 * 20261209044312_organization_two_factor_policy, which gives each app grant
 * (`oauth_consent`) the session it was last authorized from. A grant made
 * before then takes the session its newest refresh token recorded, the same
 * record the token endpoint decides a refresh by. A grant none of whose
 * refresh tokens names a session keeps no session, so its tokens are decided
 * as before: by their own signed session, else as not covered by single
 * sign-on until it is authorized again.
 *
 * Bounded batches: each statement fills at most `BATCH` grants, a filled
 * grant leaves the predicate, and a retried run resumes where it stopped.
 * Live code keeps the postcondition: every refresh token written with a
 * session fills its grant's session when the grant has none.
 */
import type {
  MigrationOwnedOnlineRepair,
  OnlineMigrationConnection,
} from "./online-migration-connection";

const BATCH = 1000;

const UNFILLED_GRANTS = `
  FROM public.oauth_consent AS consent
  JOIN public.oauth_refresh_token AS refresh
    ON refresh.client_id = consent.client_id
   AND refresh.user_id = consent.user_id
   AND refresh.reference_id = consent.reference_id
  WHERE consent.granting_session_id IS NULL
    AND consent.reference_id IS NOT NULL
    AND refresh.session_id IS NOT NULL`;

const hasUnfilledGrant = async (connection: OnlineMigrationConnection) =>
  (await connection.query(`SELECT 1 ${UNFILLED_GRANTS} LIMIT 1`)).length > 0;

export const OAUTH_GRANTING_SESSION_BACKFILL = {
  introducedBy: "20261209044312_organization_two_factor_policy",
  name: "oauth_consent_granting_session",
  readCompletion: async (connection) =>
    (await hasUnfilledGrant(connection))
      ? {
          type: "incomplete",
          reason:
            "an oauth_consent row has no granting session while one of its refresh tokens records one",
        }
      : { type: "complete" },
  repair: async (connection) => {
    for (;;) {
      const filled = await connection.query(
        `UPDATE public.oauth_consent AS target
            SET granting_session_id = newest.session_id
           FROM (
             SELECT DISTINCT ON (consent.id)
                    consent.id AS consent_id, refresh.session_id
               ${UNFILLED_GRANTS}
              ORDER BY consent.id, refresh.created_at DESC, refresh.id DESC
              LIMIT ${BATCH}
           ) AS newest
          WHERE target.id = newest.consent_id
            AND target.granting_session_id IS NULL
          RETURNING target.id`,
      );
      // A grant live traffic changed between this statement's read and its
      // write is skipped, so a short batch alone does not prove the end.
      if (filled.length < BATCH && !(await hasUnfilledGrant(connection))) {
        return { type: "complete" };
      }
    }
  },
} as const satisfies MigrationOwnedOnlineRepair;
