import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import type {
  caseLawCitationHostReopens,
  caseLawCitationKeyReopens,
} from "@/api/db/schema";
import { caseLawCitationReopenClaimLock } from "@/api/lib/db/aggregate-lock";

type ClaimOptions = {
  queue: typeof caseLawCitationHostReopens | typeof caseLawCitationKeyReopens;
  order: SQL;
  ready?: SQL;
};

/** Reserve before entering graph admission. An interrupted worker leaves a
 * retry due after a minute, doubling on repeated failures up to an hour. */
export const nextCitationReopen = ({
  queue,
  order,
  ready = sql`true`,
}: ClaimOptions) => sql`WITH next AS (
        SELECT id FROM ${queue}
         WHERE next_attempt_at <= now() AND ${ready}
         ORDER BY ${order}
         LIMIT 1
         ${caseLawCitationReopenClaimLock()}
      )
      `;

export const citationReopenBackoff = sql`attempts = queued.attempts + 1,
             last_stepped_at = now(),
             next_attempt_at = now() + least(
               interval '1 minute' * power(2, least(queued.attempts, 6)),
               interval '1 hour'
             )
        `;
