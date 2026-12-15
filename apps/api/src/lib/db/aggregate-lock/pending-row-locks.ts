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
 * `pendingIndex` reads the next rows of a partial index, in the index's own
 * order: `id`, or `key` and then `id`. It names the index's predicate
 * (`indexed`) apart from any further condition a pending row meets
 * (`extra`), and the pending predicate is the two joined
 * (`pendingRowsSql`), so every pending row is in the index by construction.
 * The query-plan registry checks `pageIndex` against `indexed` and `key`.
 *
 * Either way a statement reads at most one window, however few rows are
 * owed: a pick that reads on until it finds a batch of owed rows reads the
 * whole table once few are left. So a window is scoped by the index
 * predicate alone, and states of each row whether it is owed.
 */
export type PendingRowWindowPick = {
  kind: "window";
  pageIndex: string;
  /**
   * `query` selects the column's one value (at most one row, with no
   * parameter): the keyset bound is an id, so it orders one range only.
   */
  prefix?: { column: string; query: string };
};
export type PendingRowIndexPick = {
  kind: "pendingIndex";
  pageIndex: string;
  /** The index's predicate, over the walked relation. */
  indexed: string;
  /** What a row of the index must also meet to be pending. */
  extra?: string;
  /**
   * The text expression the index orders by before `id`; absent for an
   * index on `id` alone. Rows whose key is null come last, as the index
   * keeps them.
   */
  key?: string;
};
export type PendingRowPick = PendingRowWindowPick | PendingRowIndexPick;

/**
 * A pick and the rows it walks for. A `window` states its pending predicate;
 * a `pendingIndex` has none of its own to state, so one its index does not
 * cover cannot be written.
 */
export type PendingRows =
  | { pick: PendingRowWindowPick; pending: string }
  | { pick: PendingRowIndexPick; pending?: undefined };

/** The predicate that holds for a row still to write. */
export const pendingRowsSql = (rows: PendingRows): string => {
  if (rows.pending !== undefined) {
    return rows.pending;
  }
  const { indexed, extra } = rows.pick;
  return extra === undefined ? `(${indexed})` : `(${indexed}) AND (${extra})`;
};

/** The expression a pick orders by before `id` and resumes after, if any. */
export const pendingRowKeyOf = (pick: PendingRowPick): string | undefined =>
  pick.kind === "pendingIndex" ? pick.key : undefined;

/**
 * Where a window starts: the first row, after the bound, or at it. The bound
 * is `$2`, an id, and `$3`, its key, when the pick has one. `nullKeys` is a
 * bound among the rows whose key is null, which only `$2` orders; a
 * comparison with a key never reaches them.
 */
export type PendingRowWindowBound = {
  at: "first" | "after" | "from";
  nullKeys: boolean;
};

type PendingRowPickOptions = {
  /** The walked relation, schema-qualified. */
  relation: string;
  /** The rows this pass owes: the pending ones, narrowed by a watermark. */
  owed: string;
  pick: PendingRowPick;
  bound: PendingRowWindowBound;
};

/** The rows past `bound`, in the pick's order. */
const pendingRowBoundSql = (
  key: string | undefined,
  { at, nullKeys }: PendingRowWindowBound,
): string[] => {
  const section = nullKeys && key !== undefined ? [`(${key}) IS NULL`] : [];
  if (at === "first") {
    return section;
  }
  const past = at === "after" ? ">" : ">=";
  return key === undefined || nullKeys
    ? [...section, `id ${past} $2::uuid`]
    : [`(${key}, id) ${past} ($3::text, $2::uuid)`];
};

/**
 * One window of a pick, unlocked: the next `$1` rows from the bound, each
 * with whether this pass owes it, and with its key as `walk_key` when the
 * pick has one.
 */
export const pendingRowWindowSql = ({
  relation,
  owed,
  pick,
  bound,
}: PendingRowPickOptions): string => {
  const key = pendingRowKeyOf(pick);
  const scope: string[] = [];
  let order = key === undefined ? "id" : `${key}, id`;
  if (pick.kind === "pendingIndex") {
    scope.push(`(${pick.indexed})`);
  } else if (pick.prefix !== undefined) {
    scope.push(`${pick.prefix.column} = ANY (ARRAY(${pick.prefix.query}))`);
    order = `${pick.prefix.column}, id`;
  }
  scope.push(...pendingRowBoundSql(key, bound));
  return `SELECT id, (${owed}) AS pending${key === undefined ? "" : `, ${key} AS walk_key`}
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
    SELECT *
      FROM pending_window
     WHERE pending
       AND id NOT IN (SELECT id FROM pending_picked)
     ORDER BY ${pendingRowKeyOf(options.pick) === undefined ? "id" : "walk_key, id"}
     LIMIT 1
  )`;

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
