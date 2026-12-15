/**
 * The case-law maintenance lane's advisory-lock key, as the `(int, int)` form
 * of `pg_try_advisory_lock`. The two halves name the domain and the lane so a
 * reader of `pg_locks` can tell it from the resolver's graph lock.
 * `lib/db/aggregate-lock.ts` takes and releases it; `lib/case-law/
 * maintenance-lane.ts` decides when.
 */
export const CASE_LAW_MAINTENANCE_LANE = {
  domain: "case_law",
  lane: "maintenance",
} as const;

/**
 * The line of waiters: each waiter refused at its first try holds this key
 * shared while it polls, and a first try is refused while another session is
 * in line. Same domain as the lane.
 */
export const CASE_LAW_MAINTENANCE_LANE_LINE = {
  domain: CASE_LAW_MAINTENANCE_LANE.domain,
  lane: "maintenance_line",
} as const;
