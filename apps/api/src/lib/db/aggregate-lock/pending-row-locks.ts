/**
 * How a pending-row walk reads its windows; there is no other way to pick
 * pending rows, so a pick that scans for them cannot be written.
 *
 * `window` reads the next rows of `pageIndex` in id order, whatever they
 * hold: the whole table through its primary key, or the range of one value
 * of the index's leading column (`prefix`, `source_id` of one source). The
 * value is read as a set, so the order keeps the column and the page index
 * alone serves it; an equality lets the planner drop the column from the
 * order and walk the whole primary key.
 * `pendingIndex` reads the next rows of a partial index whose predicate is
 * the repair's own pending predicate, so it holds only rows still to write;
 * the query-plan registry checks the two predicates are one.
 *
 * Either way a statement reads at most one window, however few rows are
 * owed: a pick that reads on until it finds a batch of owed rows reads the
 * whole table once few are left.
 */
export type PendingRowPick =
  | {
      kind: "window";
      pageIndex: string;
      /**
       * `query` selects the column's one value (at most one row, with no
       * parameter): the keyset bound is an id, so it orders one range only.
       */
      prefix?: { column: string; query: string };
    }
  | { kind: "pendingIndex"; pageIndex: string };

/** Where a window starts: the first row, after `$2`, or at `$2`. */
export type PendingRowWindowBound = "first" | "after" | "from";

type PendingRowPickOptions = {
  /** The walked relation, schema-qualified. */
  relation: string;
  /** The repair's pending predicate over that relation. */
  pending: string;
  /** The rows this pass owes: `pending`, narrowed by a watermark. */
  owed: string;
  pick: PendingRowPick;
  bound: PendingRowWindowBound;
};

/**
 * One window of a pick, unlocked: the next `$1` rows from the bound (`$2`),
 * each with whether this pass owes it.
 */
export const pendingRowWindowSql = ({
  relation,
  pending,
  owed,
  pick,
  bound,
}: PendingRowPickOptions): string => {
  const scope: string[] = [];
  if (pick.kind === "pendingIndex") {
    scope.push(`(${pending})`);
  } else if (pick.prefix !== undefined) {
    scope.push(`${pick.prefix.column} = ANY (ARRAY(${pick.prefix.query}))`);
  }
  if (bound !== "first") {
    scope.push(`id ${bound === "after" ? ">" : ">="} $2::uuid`);
  }
  const order =
    pick.kind === "window" && pick.prefix !== undefined
      ? `${pick.prefix.column}, id`
      : "id";
  return `SELECT id, (${owed}) AS pending
      FROM ${relation}${scope.length === 0 ? "" : `\n     WHERE ${scope.join("\n       AND ")}`}
     ORDER BY ${order}
     LIMIT $1`;
};

/**
 * A pending-row walk's pick, as three CTEs for the batch's own statement:
 * `pending_window`, one window (`pendingRowWindowSql`); `pending_picked`,
 * its owed rows by key, locked through the batch's update and checked again
 * once locked; the lock is the update's own (no key change), so an insert
 * that references a picked row does not wait for it. With `skipLocked`, an
 * owed row a writer holds is passed over and the first such is
 * `pending_passed`; the walk comes back for it. Without it, the pick waits.
 */
export const pendingRowPickSql = ({
  skipLocked,
  ...options
}: PendingRowPickOptions & { skipLocked: boolean }): string =>
  `pending_window AS MATERIALIZED (
    ${pendingRowWindowSql(options)}
  ),
  pending_picked AS MATERIALIZED (
    SELECT id
      FROM ${options.relation}
     WHERE id IN (SELECT id FROM pending_window WHERE pending)
       AND ${options.owed}
     ORDER BY id
       FOR NO KEY UPDATE${skipLocked ? " SKIP LOCKED" : ""}
  ),
  pending_passed AS (
    SELECT id
      FROM pending_window
     WHERE pending
       AND id NOT IN (SELECT id FROM pending_picked)
     ORDER BY id
     LIMIT 1
  )`;

/**
 * The provision state seed's locks over its page, the comma-joined decision
 * ids bound as `$1`: the decisions in id order, then the extraction scopes
 * they belong to in key order.
 */
export const PROVISION_SEED_DECISION_LOCK_SQL = `SELECT id FROM case_law_decisions
   WHERE id = ANY(string_to_array($1, ',')::uuid[])
   ORDER BY id FOR NO KEY UPDATE`;
export const PROVISION_SEED_SCOPE_LOCK_SQL = `SELECT scope.country, scope.language
   FROM case_law_provision_extraction_scopes scope
   WHERE (scope.country, scope.language) IN
     (SELECT country, language FROM case_law_decisions
      WHERE id = ANY(string_to_array($1, ',')::uuid[]))
   ORDER BY scope.country, scope.language FOR SHARE OF scope`;

/**
 * The decision retirement repair's pick: up to `$1` aliased decisions that
 * carry no mark, in the alias table's key order after the id bound as `$2`,
 * each with its alias's registration time, locked through the batch's update.
 * The alias is held too, after its decision as the redaction fence takes
 * them, so a removal waits for the batch and its unretire trigger then sees
 * the mark.
 * With `skipLocked`, a row a writer holds is passed over and the repair
 * comes back for it; without it, the pick waits for that row.
 *
 * The page is chosen first, without a lock (`aliasedDecisionRetirementPageSql`):
 * each alias's decision is read in a limited subquery of its own, which is
 * never merged into the join, so a decision is only ever reached by primary
 * key from its alias, never walked in key order. Only the chosen rows are
 * then locked (`aliasedDecisionRetirementLockSql`), after their sort, so no
 * more than `$1` decisions are held and they are taken in key order.
 */
export const aliasedDecisionRetirementPickSql = (form: {
  after: boolean;
  skipLocked: boolean;
}): string =>
  `WITH chosen AS MATERIALIZED (
       ${aliasedDecisionRetirementPageSql(form)}
     )
     ${aliasedDecisionRetirementLockSql(form)}`;

/**
 * The pick's page, unlocked: up to `$1` owed decisions in the alias key order
 * after `$2`, whether or not a writer holds them, so a caller can walk past a
 * page whose rows are all held.
 */
export const aliasedDecisionRetirementPageSql = ({
  after,
}: {
  after: boolean;
}): string =>
  `SELECT alias.retired_decision_id AS id
         FROM public.case_law_decision_aliases AS alias
        CROSS JOIN LATERAL (
          SELECT 1
            FROM public.case_law_decisions AS owed
           WHERE owed.id = alias.retired_decision_id
             AND owed.retired_at IS NULL
           LIMIT 1
        ) AS owed_row${after ? "\n        WHERE alias.retired_decision_id > $2::uuid" : ""}
        ORDER BY alias.retired_decision_id
        LIMIT $1`;

/** The pick's locks, over the page a `chosen` relation holds. */
export const aliasedDecisionRetirementLockSql = ({
  skipLocked,
}: {
  skipLocked: boolean;
}): string =>
  `SELECT decision.id, alias.created_at
       FROM public.case_law_decisions AS decision
       JOIN public.case_law_decision_aliases AS alias
         ON alias.retired_decision_id = decision.id
      WHERE decision.id = ANY (ARRAY(SELECT chosen.id FROM chosen))
        AND decision.retired_at IS NULL
      ORDER BY alias.retired_decision_id
        FOR UPDATE OF decision${skipLocked ? " SKIP LOCKED" : ""}
        FOR KEY SHARE OF alias${skipLocked ? " SKIP LOCKED" : ""}`;
