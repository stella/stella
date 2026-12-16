/**
 * The values a withdrawal hold (`case_law_withdrawal_holds`) takes: who holds
 * a withdrawn decision's text back, and how far its work has come. Kept apart
 * from the store so the schema can name them.
 */

/** The two owners that withdraw a decision's text from publication. */
export const WITHDRAWAL_HOLD_OWNER = {
  /** An erasure of a supplement the judgment composed. */
  ERASURE: "erasure",
  /** A supplement row absorbed into the judgment that composes it. */
  ABSORPTION: "absorption",
} as const;

export type WithdrawalHoldOwner =
  (typeof WITHDRAWAL_HOLD_OWNER)[keyof typeof WITHDRAWAL_HOLD_OWNER];

export const WITHDRAWAL_HOLD_OWNERS = [
  WITHDRAWAL_HOLD_OWNER.ERASURE,
  WITHDRAWAL_HOLD_OWNER.ABSORPTION,
] as const satisfies readonly WithdrawalHoldOwner[];

export const WITHDRAWAL_HOLD_STATE = {
  /** The owner's work on the row is unfinished; it is retried when due. */
  PENDING: "pending",
  /**
   * The absorption is complete: the row stays withdrawn for as long as the
   * judgment holds its supplement, and the hold is the record its documented
   * revert reads.
   */
  ABSORBED: "absorbed",
  /**
   * The judgment cannot be rebuilt from what is stored, for the typed reason
   * the hold carries; it is counted, and never retried as if it would succeed.
   */
  CANNOT_REBUILD: "cannot-rebuild",
  /**
   * The row is not absorbed and stays withdrawn: its decision takes no more
   * rows, and the hold keeps that error's tag, or its decision was taken down
   * while the row stood beside it, and the hold names no error. It is counted,
   * and not retried on a schedule; the supplement's next placement asks again.
   */
  REFUSED: "refused",
} as const;

export type WithdrawalHoldState =
  (typeof WITHDRAWAL_HOLD_STATE)[keyof typeof WITHDRAWAL_HOLD_STATE];

export const WITHDRAWAL_HOLD_STATES = [
  WITHDRAWAL_HOLD_STATE.PENDING,
  WITHDRAWAL_HOLD_STATE.ABSORBED,
  WITHDRAWAL_HOLD_STATE.CANNOT_REBUILD,
  WITHDRAWAL_HOLD_STATE.REFUSED,
] as const satisfies readonly WithdrawalHoldState[];

/** Why a judgment cannot be rebuilt from what is stored. */
export const CANNOT_REBUILD_REASON = {
  /** The judgment's row names no stored publisher payload. */
  NO_STORED_PAYLOAD: "no-stored-payload",
  /** The source's adapter cannot rebuild a decision from a stored payload. */
  NO_REBUILDING_ADAPTER: "no-rebuilding-adapter",
  /**
   * The stored payload is read but does not rebuild this judgment: the parser
   * rejects it, or it names another decision.
   */
  STORED_PAYLOAD_REJECTED: "stored-payload-rejected",
} as const;

export type CannotRebuildReason =
  (typeof CANNOT_REBUILD_REASON)[keyof typeof CANNOT_REBUILD_REASON];

export const CANNOT_REBUILD_REASONS = [
  CANNOT_REBUILD_REASON.NO_STORED_PAYLOAD,
  CANNOT_REBUILD_REASON.NO_REBUILDING_ADAPTER,
  CANNOT_REBUILD_REASON.STORED_PAYLOAD_REJECTED,
] as const satisfies readonly CannotRebuildReason[];
