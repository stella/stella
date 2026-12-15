/**
 * Which piece of reconciliation work a source owes next, and when a slice is
 * done being hunted.
 *
 * Kept free of the database and the publisher so the priority order and the
 * settledness rule can be exercised on their own: both are invariants of the
 * loop rather than of any one source, and both are silent when wrong — a
 * mis-ordered priority looks like a slow loop, and a settledness rule that
 * never reaches a fixed point looks like a loop that is always busy.
 */

import { panic, Result } from "better-result";
import * as v from "valibot";

import type { SourceSliceWalk } from "@stll/case-law-ingestion-core/ingestion-types";
import { DAY_IN_MS } from "@stll/time";

import { ConfigurationError } from "@/api/lib/errors/tagged-errors";
import { isRecord } from "@/api/lib/type-guards";

/**
 * How long a slice's ledger row stays authoritative. A publisher keeps adding
 * to a slice after first listing it, so a walked slice is a statement about a
 * moment, not a settlement; a day is long enough that the tip window is a
 * fixed, small amount of work and short enough that a late arrival is found
 * while it still matters.
 */
export const RECONCILIATION_SLICE_STALE_MS = DAY_IN_MS;

/**
 * How long a settled slice's ledger row stands before the loop is willing to
 * spend an otherwise-idle turn proving it again.
 *
 * A slice that settles early is never re-selected: the row records what the
 * publisher listed on the day it was walked, and a publisher that keeps
 * adding to a slice for months afterwards makes that number quietly wrong.
 * Measured on one publisher's judgment-date slices, a slice holds roughly one
 * item at a fortnight old, a couple of hundred at four months and several
 * hundred at sixteen; the same happens wherever language variants or late
 * publication arrive after the fact. Nothing surfaces it, because a settled
 * row looks exactly like a complete one.
 *
 * A month is the trade: long enough that re-walking history is a rounding
 * error against the tip's daily cadence, short enough that a slice which grew
 * is found within one quarter of its own drift.
 */
export const RECONCILIATION_SETTLED_RECHECK_MS = 30 * DAY_IN_MS;

/**
 * How long a slice whose last walk failed rests before it is walked again.
 *
 * A failed walk records its slice, so the source's other work goes on around
 * it; this decides only how soon the failure is re-tested. A day: the tip's
 * own cadence, and long enough that a slice nothing can list costs one turn a
 * day rather than one an hour, while a publisher fix or an adapter release
 * is picked up within the same day.
 */
export const RECONCILIATION_FAILED_SLICE_RETRY_MS = DAY_IN_MS;

/** Why a slice was chosen, for the summary and nothing else. */
export const SLICE_WALK_REASON = {
  /** Inside the tip window, where the publisher is still filling in. */
  TIP: "tip",
  /** Held fewer identities than were listed, and the row has gone stale. */
  SHORT: "short",
  /**
   * A whole-source slice that still owes decisions no item tracks: walked
   * again without waiting its day, so its backlog drains walk by walk.
   */
  BACKLOG: "backlog",
  /** Its last walk failed and the retry has come due. */
  RETRY: "retry",
  /** A crawl validated the same complete listing after the last failure. */
  CRAWL_RECOVERY: "crawl-recovery",
  /** Never surveyed at all; the sweep works backward through history. */
  SWEEP: "sweep",
  /** Settled long ago; walked again to prove the ledger still describes it. */
  RECHECK: "recheck",
} as const;

export type SliceWalkReason =
  (typeof SLICE_WALK_REASON)[keyof typeof SLICE_WALK_REASON];

/**
 * One iteration's work for one source. `idle` is a real answer, not an
 * absence: the source is fully surveyed and nothing is due, and the runner
 * loop backs off on it.
 */
export type ReconciliationWorkUnit =
  | { type: "parked-retries" }
  | {
      type: "slice";
      slice: string;
      reason: SliceWalkReason;
      publicationWideListing?: boolean;
    }
  | { type: "textless-detail-rechecks" }
  | { type: "idle" };

/** A coverage-ledger row as the selection reads it. */
export type LedgerSlice = {
  slice: string;
  /** Distinct keyable identities the publisher listed for the slice. */
  reported: number;
  /** How many of those were held when the slice was last walked. */
  collected: number;
  checkedAt: Date;
};

/** A short ledger row plus the items that slice has retired. */
export type ShortSliceCandidate = LedgerSlice & {
  /** Items retired for this slice; they are accounted for, not missing. */
  terminal: number;
};

/**
 * Whether a slice still owes anything.
 *
 * Without the terminal term this never reaches a fixed point: an item the
 * publisher lists and never serves keeps `collected` below `reported`
 * forever, so the slice is re-selected, re-walked and re-fetched on every
 * pass. Counting retired items as accounted for is what ends the hunt.
 */
export const isSliceSettled = ({
  collected,
  reported,
  terminal,
}: ShortSliceCandidate): boolean => collected + terminal >= reported;

/** A whole-source slice's ledger row and its tracked items, as the backlog rule reads them. */
export type WholeSourceLedger = {
  slice: string;
  reported: number;
  collected: number;
  /** Items parked for a retry of their own; their backoff paces them. */
  parked: number;
  terminal: number;
  /** Whether the slice's last walk failed; a failure waits for the retry arm. */
  failed: boolean;
  /** Document requests left in the UTC day under the source's declared ceiling. */
  documentRequestsLeft: number;
  /** Whether a census of the slice settled during the current UTC day. */
  listedToday: boolean;
};

/**
 * The whole-source slice when it still owes decisions that no tracked item
 * accounts for, else null.
 *
 * Parked items are left out on purpose: each waits on its own backoff, and a
 * slice owed only parked items would otherwise be walked, and its whole
 * listing read, on every turn while nothing could be fetched. A failed walk
 * is the retry arm's, which rests a day. A day with no document requests
 * left owes the publisher nothing more: the backlog waits for the next one.
 * Nor does a slice listed today: a gap its census could not explain with
 * items is the same gap on a second listing that day, while the day's
 * requests stay with the retries of its owed and parked items.
 */
export const wholeSourceBacklogOf = (
  ledger: WholeSourceLedger | null,
): string | null => {
  if (
    ledger === null ||
    ledger.failed ||
    ledger.listedToday ||
    ledger.documentRequestsLeft === 0
  ) {
    return null;
  }
  const { collected, parked, reported, slice, terminal } = ledger;
  return reported - collected - parked - terminal > 0 ? slice : null;
};

export type ShortSlicePartition = {
  /**
   * Accounted for: held plus retired covers what the publisher listed. These
   * owe no walk, but their ledger rows must still be touched — see
   * `partitionShortSliceCandidates`.
   */
  settled: ShortSliceCandidate[];
  /** Still owed. Only these are selectable work. */
  unsettled: ShortSliceCandidate[];
};

/**
 * Split the short ledger rows into the ones that still owe a walk and the ones
 * that only look like they do.
 *
 * Both halves matter. A settled row stays permanently short — that is what
 * settled means — so it is never re-walked and its `checkedAt` never moves.
 * Left alone it is therefore the oldest-checked row forever, and since the
 * candidate read is a bounded oldest-first window, enough settled rows fill
 * that window completely and every genuinely unsettled slice behind them
 * becomes unreachable. The caller touches the settled half to rotate it out of
 * the window and selects only from the unsettled half.
 *
 * Kept here rather than inside the selection so the settledness rule is
 * applied in exactly one place, by the one caller that can also do something
 * about a settled row.
 */
export const partitionShortSliceCandidates = (
  candidates: readonly ShortSliceCandidate[],
): ShortSlicePartition => {
  const partition: ShortSlicePartition = { settled: [], unsettled: [] };
  for (const candidate of candidates) {
    if (isSliceSettled(candidate)) {
      partition.settled.push(candidate);
    } else {
      partition.unsettled.push(candidate);
    }
  }
  return partition;
};

/**
 * The floor a source's own configuration puts under its slice walk.
 *
 * Loose, like the walk policy beside it: the configuration carries whatever
 * else that source needs, and an absent key is a source with no floor.
 */
const sliceFloorSchema = v.looseObject({
  reconciliation: v.optional(
    v.looseObject({
      firstSlice: v.optional(v.pipe(v.string(), v.minLength(1))),
    }),
  ),
});

/**
 * Whether two slices are written the same way: digits where the other has
 * digits, the same characters everywhere else.
 *
 * A slice grammar lives in its adapter, so this compares a candidate against
 * a slice the adapter produced instead of restating one: `2024-foo` against
 * `2020-10-01` differs, `2001-ufs` against `1993-ufs` does not. It says
 * nothing about what the value means — `2010-13` is shaped like a month —
 * only that it is not written like something this source walks.
 */
const sharesSliceShape = (candidate: string, known: string): boolean => {
  if (candidate.length !== known.length) {
    return false;
  }
  const isDigit = (char: string): boolean => char >= "0" && char <= "9";
  return Array.from(known).every((char, index) => {
    const candidateChar = candidate.charAt(index);
    return isDigit(char) ? isDigit(candidateChar) : candidateChar === char;
  });
};

export type FloorSliceWalkOptions<TWalk extends SourceSliceWalk> = {
  /** Names the source in the refusal an operator reads. */
  adapterKey: string;
  /** The source's `config` column, whatever JSON the row holds. */
  config: unknown;
  now: Date;
  walk: TWalk;
};

/**
 * The walk a source is actually swept over: the adapter's, floored by its
 * configuration.
 *
 * The adapter's `firstSlice` is what the publisher can serve; the
 * configuration says how much of that this deployment sweeps. The effective
 * floor is therefore the later of the two — a configured floor may narrow the
 * sweep, never widen it past what the publisher has — and it is applied by
 * replacing the walk, so everything downstream (the tip window, the sweep's
 * next slice, whatever the ledger is asked to cover) reads one floor rather
 * than each re-deriving it.
 *
 * The configured value is compared, never handed to the adapter: it is a
 * slice in the adapter's own grammar as an operator typed it, and a walk that
 * parses its slices panics on one it cannot read. Comparison is enough, since
 * slices sort in walk order. What comparison alone cannot catch is a value
 * that is no slice at all, which would narrow the sweep to a boundary nobody
 * chose, so a floor is refused unless it is written like a slice this source
 * walks and sits at or below the source's newest one.
 */
export const floorSliceWalk = <TWalk extends SourceSliceWalk>({
  adapterKey,
  config,
  now,
  walk,
}: FloorSliceWalkOptions<TWalk>): Result<TWalk, ConfigurationError> => {
  const refuse = (detail: string): Result<never, ConfigurationError> =>
    Result.err(
      new ConfigurationError({
        message: `${adapterKey}: unusable reconciliation floor — ${detail}`,
      }),
    );

  // The column is JSON, so a row can hold any JSON value and older rows do
  // hold a string. A value that is not an object cannot carry the key, so it
  // states no floor rather than a broken one; only a stated floor can be
  // malformed, and that is refused below.
  if (!isRecord(config)) {
    return Result.ok(walk);
  }

  const parsed = v.safeParse(sliceFloorSchema, config);
  if (!parsed.success) {
    return refuse(v.summarize(parsed.issues));
  }

  const configured = parsed.output.reconciliation?.firstSlice;
  if (configured === undefined) {
    return Result.ok(walk);
  }

  const tip = walk.sliceOf(now);
  // Shape first, because ordering cannot catch a value that sorts inside the
  // source's range without being one of its slices: "2024-foo" sits between
  // a 2020 first slice and a 2026 tip, and floors the sweep at whatever
  // "2024-" happens to sort against. The shapes come from two slices the
  // adapter itself produced, so nothing here has to know a grammar, and an
  // adapter that changes one cannot leave a stale copy behind.
  if (
    ![walk.firstSlice, tip].some((known) => sharesSliceShape(configured, known))
  ) {
    return refuse(
      `"${configured}" is not shaped like a slice of this source, such as "${tip}"`,
    );
  }
  if (configured > tip) {
    return refuse(
      `"${configured}" sorts after the newest slice this source has, "${tip}"`,
    );
  }

  // A floor at or below the publisher's own first slice asks for history the
  // publisher does not serve; the adapter's floor stands.
  if (configured <= walk.firstSlice) {
    return Result.ok(walk);
  }

  return Result.ok({
    ...walk,
    firstSlice: configured,
    previousSlice: (slice: string): string | null => {
      const previous = walk.previousSlice(slice);
      return previous === null || previous < configured ? null : previous;
    },
  });
};

/**
 * The slices near the tip, newest first.
 *
 * Bounded by `tipWindowDays` and by the adapter's own `previousSlice`, which
 * stops at the first slice the publisher can list, so a source younger than
 * the window yields only the slices that exist.
 */
export const tipWindowSlices = (
  reconciliation: SourceSliceWalk,
  now: Date,
): string[] => {
  if (reconciliation.tipWindowDays < 1) {
    panic(
      `tipWindowDays must be at least 1, got ${reconciliation.tipWindowDays}`,
    );
  }
  const slices: string[] = [];
  let cursor: string | null = reconciliation.sliceOf(now);
  while (cursor !== null && slices.length < reconciliation.tipWindowDays) {
    slices.push(cursor);
    cursor = reconciliation.previousSlice(cursor);
  }
  return slices;
};

/**
 * Newest slice first. A plain byte comparison, never a collator: slices are
 * opaque keys whose ordering the ledger relies on, and a locale-aware
 * comparison would make that ordering depend on where the loop runs.
 */
const compareSlicesDescending = (left: string, right: string): number => {
  if (left === right) {
    return 0;
  }
  return left < right ? 1 : -1;
};

export type SelectReconciliationWorkUnitInput = {
  now: Date;
  /** Whether any parked item's next attempt has come due. */
  hasDueParkedItems: boolean;
  /** Whether an opted-in source has an old textless held detail to re-read. */
  hasDueTextlessDetailRechecks?: boolean | undefined;
  /** Tip-window slices, newest first. */
  tipSlices: readonly string[];
  tipCadence?: SourceSliceWalk["tipCadence"];
  /**
   * When each tip slice was last read; absent means never. An owed slice no
   * walk has finished carries `SLICE_NEVER_READ_AT`, so it reads as stale.
   */
  tipCheckedAt: ReadonlyMap<string, Date>;
  /**
   * The source's one staged walk, which its owning candidate resumes. While it
   * exists no other candidate may read a listing.
   */
  pendingWalk?:
    { slice: string; reason: SliceWalkReason | "parked-retries" } | undefined;
  /**
   * Whether a parked retry verifies against a fresh listing, which makes it
   * listing work. Fixed by the source's adapter.
   */
  parkedRetriesReadListing: boolean;
  /**
   * The shared load governor holds listing work: no candidate that reads a
   * listing is due, the staged walk's owner included, so no page is read, no
   * row locked and no publisher asked until the hold ends. Work that reads no
   * listing keeps its turns.
   */
  listingHeld?: boolean | undefined;
  /**
   * When each candidate last took a turn, keyed by `RECONCILIATION_CANDIDATE`
   * or `tipCandidateKey`. Absent means never; with no map at all every
   * candidate ties and the order below decides.
   */
  attempts?: ReadonlyMap<string, number> | undefined;
  /** The oldest eligible publication retry that requires the wider listing budget. */
  wideRetrySlice?: string | undefined;
  /**
   * Stale short ledger rows that still owe a walk, oldest-checked first.
   * The ledger reader excludes slices accounted for by terminal items before
   * bounding its candidate window.
   */
  unsettledShortSlices: readonly LedgerSlice[];
  /**
   * The source's whole-source slice when its last walk left decisions that
   * no tracked item accounts for; null otherwise. See
   * `wholeSourceBacklogOf`.
   */
  wholeSourceBacklog?: string | null | undefined;
  /**
   * The oldest-checked slice whose last walk failed, if the source has one.
   * Whether it has rested long enough is decided here, against
   * `failedRetryAfterMs`.
   */
  failedCandidate: FailedSliceCandidate | null;
  /** The newest never-surveyed slice below the tip window, if any remain. */
  sweepSlice: string | null;
  /**
   * Slices whose last walk threw in this process and whose retry is not yet
   * due.
   *
   * A failed walk is recorded in the ledger, so the sweep and the backlog
   * move on around it; but the tip is re-derived from the clock each turn
   * and a failed tip slice would be handed straight back. Holding the failed
   * slice out of the order until its retry comes due costs that slice its
   * turns and nobody else's.
   */
  slicesHeldForRetry: ReadonlySet<string>;
  /**
   * The oldest-checked settled slice below the tip window, if the source has
   * one. Which rows count as settled is the assembly's question, since only it
   * can read the ledger; whether this one is old enough to walk is decided
   * here, against `recheckAfterMs`.
   */
  recheckCandidate: LedgerSlice | null;
  staleAfterMs: number;
  recheckAfterMs: number;
  failedRetryAfterMs: number;
};

/** A ledger row whose last walk failed, as the selection reads it. */
export type FailedSliceCandidate = {
  slice: string;
  checkedAt: Date;
};

/** Keys under which `attempts` records the kinds of owed work. */
export const RECONCILIATION_CANDIDATE = {
  PARKED_RETRIES: "parked-retries",
  HISTORY: "history",
  TEXTLESS_DETAIL_RECHECKS: "textless-detail-rechecks",
} as const;

/** Each tip slice is a candidate of its own. */
export const tipCandidateKey = (slice: string): string => `tip:${slice}`;

type Candidate = {
  key: string;
  unit: Exclude<ReconciliationWorkUnit, { type: "idle" }>;
};

/**
 * The next work unit and the candidate it serves. Every kind of owed work
 * that is due is a candidate: due parked retries, each due tip slice, the
 * history (below), and due textless rechecks. The one whose last attempt
 * finished longest ago goes next, and an attempt counts whatever its result.
 * Nothing due is therefore passed over more often than there are other
 * candidates. Never-attempted work ties first; ties keep the order of the
 * list above, so without `attempts` it is a fixed priority order.
 *
 * The staged walk belongs to the candidate that owns its slice, which
 * resumes it. A tip is due once stale, which an unfinished tip is at once, or
 * while it owns the staged walk; among tips the never-walked, then the oldest-checked,
 * then the newest slice breaks a tie.
 *
 * History is one candidate, so its unbounded length cannot crowd out the
 * tip. Inside it the order is fixed: the staged walk of a slice outside the
 * tip window, a publication retry that needs the wide budget, a whole-source
 * backlog, stale short slices, a failed slice rested for its day, the sweep
 * newest first, and last a settled slice whose row has gone old. The recheck
 * is the only walk of a slice nothing is known to owe, so it waits until
 * history owes nothing else.
 */
export const selectReconciliationCandidate = (
  input: SelectReconciliationWorkUnitInput,
): {
  unit: ReconciliationWorkUnit;
  candidate: string | undefined;
  due: readonly string[];
  /** Due listing work held back behind another candidate's staged walk. */
  blocked: readonly string[];
} => {
  const {
    attempts,
    hasDueParkedItems,
    hasDueTextlessDetailRechecks,
    now,
    pendingWalk,
    slicesHeldForRetry,
    staleAfterMs,
    tipCadence,
    tipCheckedAt,
    tipSlices,
  } = input;
  const candidates: Candidate[] = [];
  if (hasDueParkedItems || pendingWalk?.reason === "parked-retries") {
    candidates.push({
      key: RECONCILIATION_CANDIDATE.PARKED_RETRIES,
      unit: { type: "parked-retries" },
    });
  }
  const walkReason = (slice: string) =>
    pendingWalk?.slice === slice && pendingWalk.reason !== "parked-retries"
      ? pendingWalk.reason
      : undefined;
  const checkedAtMs = (slice: string) =>
    tipCheckedAt.get(slice)?.getTime() ?? Number.NEGATIVE_INFINITY;
  // A 140-day window otherwise consumes 140 turns every day. A tiered source
  // revisits the first week daily, the rest of the first four weeks weekly
  // and older dates monthly. A first walk is always due.
  const staleBefore = (age: number) =>
    now.getTime() -
    (tipCadence === "tiered" && age >= 7
      ? (age < 28 ? 7 : 30) * staleAfterMs
      : staleAfterMs);
  // An unfinished tip reads as stale at once. A failed one is stamped when it
  // failed, so it rests until stale: as long as the failed-slice arm rests one
  // below the window.
  const dueTips = tipSlices
    .filter(
      (slice, age) =>
        !slicesHeldForRetry.has(slice) &&
        (walkReason(slice) !== undefined ||
          checkedAtMs(slice) < staleBefore(age)),
    )
    .toSorted(
      (left, right) =>
        checkedAtMs(left) - checkedAtMs(right) ||
        compareSlicesDescending(left, right),
    );
  for (const slice of dueTips) {
    candidates.push({
      key: tipCandidateKey(slice),
      unit: {
        type: "slice",
        slice,
        reason: walkReason(slice) ?? SLICE_WALK_REASON.TIP,
      },
    });
  }
  const history = historyUnit(input);
  if (history !== undefined) {
    candidates.push({ key: RECONCILIATION_CANDIDATE.HISTORY, unit: history });
  }
  if (hasDueTextlessDetailRechecks === true) {
    candidates.push({
      key: RECONCILIATION_CANDIDATE.TEXTLESS_DETAIL_RECHECKS,
      unit: { type: "textless-detail-rechecks" },
    });
  }
  // While a walk is staged only its owner reads a listing, so no page is asked
  // for that the source's one staging slot could not keep. Work that needs no
  // listing keeps taking turns beside it.
  const owner = walkOwnerOf(pendingWalk, tipSlices);
  const eligible = candidates.filter(({ key, unit }) => {
    if (!readsListing(unit, input.parkedRetriesReadListing)) {
      return true;
    }
    if (input.listingHeld === true) {
      return false;
    }
    return owner === undefined || key === owner;
  });
  const lastAttempt = (key: string) =>
    attempts?.get(key) ?? Number.NEGATIVE_INFINITY;
  let chosen: Candidate | undefined;
  for (const candidate of eligible) {
    if (
      chosen === undefined ||
      lastAttempt(candidate.key) < lastAttempt(chosen.key)
    ) {
      chosen = candidate;
    }
  }
  const due = eligible.map(({ key }) => key);
  const blocked = candidates.flatMap(({ key }) =>
    due.includes(key) ? [] : [key],
  );
  return chosen === undefined
    ? { unit: { type: "idle" }, candidate: undefined, due, blocked }
    : { unit: chosen.unit, candidate: chosen.key, due, blocked };
};

/** The candidate that resumes the staged walk, if there is one. */
const walkOwnerOf = (
  walk: SelectReconciliationWorkUnitInput["pendingWalk"],
  tipSlices: readonly string[],
): string | undefined => {
  if (walk === undefined) {
    return undefined;
  }
  if (walk.reason === "parked-retries") {
    return RECONCILIATION_CANDIDATE.PARKED_RETRIES;
  }
  return tipSlices.includes(walk.slice)
    ? tipCandidateKey(walk.slice)
    : RECONCILIATION_CANDIDATE.HISTORY;
};

/** Whether a unit asks the publisher for a listing. */
export const readsListing = (
  unit: ReconciliationWorkUnit,
  parkedRetriesReadListing: boolean,
): boolean =>
  unit.type === "slice" ||
  (unit.type === "parked-retries" && parkedRetriesReadListing);

export const selectReconciliationWorkUnit = (
  input: SelectReconciliationWorkUnitInput,
): ReconciliationWorkUnit => selectReconciliationCandidate(input).unit;

const historyUnit = ({
  failedCandidate,
  failedRetryAfterMs,
  now,
  pendingWalk,
  recheckAfterMs,
  recheckCandidate,
  slicesHeldForRetry,
  sweepSlice,
  tipSlices,
  unsettledShortSlices,
  wholeSourceBacklog,
  wideRetrySlice,
}: SelectReconciliationWorkUnitInput):
  Exclude<ReconciliationWorkUnit, { type: "idle" }> | undefined => {
  if (
    pendingWalk !== undefined &&
    pendingWalk.reason !== "parked-retries" &&
    !tipSlices.includes(pendingWalk.slice) &&
    !slicesHeldForRetry.has(pendingWalk.slice)
  ) {
    return {
      type: "slice",
      slice: pendingWalk.slice,
      reason: pendingWalk.reason,
    };
  }

  if (wideRetrySlice !== undefined) {
    return {
      type: "slice",
      slice: wideRetrySlice,
      reason: SLICE_WALK_REASON.RETRY,
      publicationWideListing: true,
    };
  }

  if (
    wholeSourceBacklog !== null &&
    wholeSourceBacklog !== undefined &&
    !slicesHeldForRetry.has(wholeSourceBacklog)
  ) {
    return {
      type: "slice",
      slice: wholeSourceBacklog,
      reason: SLICE_WALK_REASON.BACKLOG,
    };
  }

  // The reader already excluded slices settled through retirement.
  const owed = unsettledShortSlices.find(
    ({ slice }) => !slicesHeldForRetry.has(slice),
  );
  if (owed !== undefined) {
    return {
      type: "slice",
      slice: owed.slice,
      reason: SLICE_WALK_REASON.SHORT,
    };
  }

  // The rest, like the recheck's, is decided here rather than in the query
  // that reads the row: same clock arithmetic as the tip's staleness, kept
  // where a test can reach it without a database.
  if (
    failedCandidate !== null &&
    !slicesHeldForRetry.has(failedCandidate.slice) &&
    failedCandidate.checkedAt.getTime() < now.getTime() - failedRetryAfterMs
  ) {
    return {
      type: "slice",
      slice: failedCandidate.slice,
      reason: SLICE_WALK_REASON.RETRY,
    };
  }

  if (sweepSlice !== null && !slicesHeldForRetry.has(sweepSlice)) {
    return {
      type: "slice",
      slice: sweepSlice,
      reason: SLICE_WALK_REASON.SWEEP,
    };
  }

  // An ordinary walk, deliberately: a slice the publisher has since grown
  // records short afterwards and re-enters the normal cycle at priority 3,
  // so the recheck needs no repair path of its own.
  //
  // The age test lives here rather than in the query that reads the row: it is
  // the same clock arithmetic the tip's staleness runs on, and a cutoff pushed
  // into SQL would be the one part of the priority order no test could reach
  // without a database.
  if (
    recheckCandidate !== null &&
    !slicesHeldForRetry.has(recheckCandidate.slice) &&
    recheckCandidate.checkedAt.getTime() < now.getTime() - recheckAfterMs
  ) {
    return {
      type: "slice",
      slice: recheckCandidate.slice,
      reason: SLICE_WALK_REASON.RECHECK,
    };
  }

  return undefined;
};
