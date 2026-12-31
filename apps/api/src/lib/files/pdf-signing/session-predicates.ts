import { eq, isNull, lte, not } from "drizzle-orm";

import { anyOf } from "@/api/db/predicates";
import { pdfSigningSessions } from "@/api/db/schema";

export const pdfSigningSessionHasExpired = (now: Date) =>
  // oxlint-disable-next-line no-truncated-timestamp-comparison/no-truncated-timestamp-comparison -- cutoff read from the caller's clock, never round-tripped through the database
  lte(pdfSigningSessions.tokenExpiresAt, now);

/** Active signing exchanges are open sessions whose token TTL has not lapsed. */
export const livePdfSigningSessionPredicates = (now: Date) => [
  eq(pdfSigningSessions.status, "open"),
  not(pdfSigningSessionHasExpired(now)),
];

/** Open exchanges that ended unnoticed: expired, or never redeemed by stella
 * desktop. */
export const replaceablePdfSigningSessionPredicates = (now: Date) => [
  eq(pdfSigningSessions.status, "open"),
  anyOf([
    pdfSigningSessionHasExpired(now),
    isNull(pdfSigningSessions.handoffConsumedAt),
  ]),
];
