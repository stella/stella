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
 * Governed batches (`createPendingRowBackfill`): the shared runtime sizes
 * each batch, gives its transaction lock and statement budgets, and holds the
 * pass under database load. Only a grant still owed is selected and only its
 * granting session is written, guarded by the same predicate: a filled grant
 * leaves the selection, a re-run changes nothing, and an interrupted pass
 * resumes where it stopped. Live code keeps the postcondition: every refresh
 * token written with a session fills its grant's session when the grant has
 * none.
 */
import { panic } from "better-result";

import { isRecord } from "@/api/lib/type-guards";

import {
  createPendingRowBackfill,
  type PendingRowBackfillOptions,
} from "./pending-row-backfill";

const BATCH = 500;

/** A grant still owed its session, as a predicate over `oauth_consent`. */
const OWED = `oauth_consent.granting_session_id IS NULL
  AND oauth_consent.reference_id IS NOT NULL
  AND EXISTS (
    SELECT 1 FROM public.oauth_refresh_token AS refresh
     WHERE refresh.client_id = oauth_consent.client_id
       AND refresh.user_id = oauth_consent.user_id
       AND refresh.reference_id = oauth_consent.reference_id
       AND refresh.session_id IS NOT NULL)`;

/**
 * One batch: `$1` is the batch size and, after the first batch, `$2` the last
 * grant id of the previous one. Each picked grant takes the session of its
 * newest refresh token that names one.
 */
const batchSql = (after: boolean) => `
  WITH picked AS MATERIALIZED (
    SELECT oauth_consent.id
      FROM public.oauth_consent
     WHERE ${OWED}${after ? "\n       AND oauth_consent.id > $2" : ""}
     ORDER BY oauth_consent.id
     LIMIT $1
  ),
  newest AS (
    SELECT DISTINCT ON (consent.id) consent.id, refresh.session_id
      FROM picked
      JOIN public.oauth_consent AS consent ON consent.id = picked.id
      JOIN public.oauth_refresh_token AS refresh
        ON refresh.client_id = consent.client_id
       AND refresh.user_id = consent.user_id
       AND refresh.reference_id = consent.reference_id
     WHERE refresh.session_id IS NOT NULL
     ORDER BY consent.id, refresh.created_at DESC, refresh.id DESC
  ),
  filled AS (
    UPDATE public.oauth_consent AS target
       SET granting_session_id = newest.session_id
      FROM newest
     WHERE target.id = newest.id
       AND target.granting_session_id IS NULL
    RETURNING target.id
  )
  SELECT (SELECT id FROM picked ORDER BY id DESC LIMIT 1) AS last_id,
         (SELECT count(*)::int FROM filled) AS filled`;

const decodeBatch = (
  row: unknown,
): { lastId: string | null; filled: number } => {
  if (!isRecord(row)) {
    return panic("Invalid granting session batch row");
  }
  const lastId = row["last_id"];
  const filled = row["filled"];
  return (typeof lastId === "string" || lastId === null) &&
    typeof filled === "number"
    ? { lastId, filled }
    : panic("Invalid granting session batch row");
};

export const createOAuthGrantingSessionBackfill = ({
  batchSize = BATCH,
  ...options
}: PendingRowBackfillOptions = {}) =>
  createPendingRowBackfill(
    {
      name: "oauth-consent-granting-session",
      introducedBy: "20261209044312_organization_two_factor_policy",
      tableName: "oauth_consent",
      pending: OWED,
      reason:
        "grants authorized before their session was recorded await the session their refresh tokens name",
      batchSize,
      walk: { workspaceSized: true, needsIndexes: [] },
      batch: async ({ tx, size, cursor }) => {
        const { lastId, filled } = decodeBatch(
          (
            await tx.query(
              batchSql(cursor !== null),
              cursor === null ? [size] : [size, cursor],
            )
          ).at(0),
        );
        return lastId === null
          ? { cursor: null, done: true, value: 0 }
          : { cursor: lastId, done: false, value: filled };
      },
    },
    options,
  );

export const OAUTH_GRANTING_SESSION_BACKFILL =
  createOAuthGrantingSessionBackfill();
