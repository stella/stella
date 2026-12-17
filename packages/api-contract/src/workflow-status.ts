export const WORK_OBLIGATION_TYPE = {
  TASK: "task",
  DEADLINE: "deadline",
} as const;

export const WORK_OBLIGATION_TYPES = Object.freeze([
  WORK_OBLIGATION_TYPE.TASK,
  WORK_OBLIGATION_TYPE.DEADLINE,
] as const);
export type WorkObligationType = (typeof WORK_OBLIGATION_TYPES)[number];

true satisfies Exclude<
  (typeof WORK_OBLIGATION_TYPE)[keyof typeof WORK_OBLIGATION_TYPE],
  WorkObligationType
> extends never
  ? true
  : never;

/** Governed work-obligation lifecycle values shared by the API and clients. */
export const WORK_OBLIGATION_STATUS = {
  UNASSIGNED: "unassigned",
  AWAITING_ACKNOWLEDGEMENT: "awaiting_acknowledgement",
  ACTIVE: "active",
  COMPLETED: "completed",
  CANCELLED: "cancelled",
} as const;

export type WorkObligationStatus =
  (typeof WORK_OBLIGATION_STATUS)[keyof typeof WORK_OBLIGATION_STATUS];

const defineWorkObligationStatuses = <
  const TStatuses extends readonly [
    WorkObligationStatus,
    ...WorkObligationStatus[],
  ],
>(
  statuses: Exclude<WorkObligationStatus, TStatuses[number]> extends never
    ? TStatuses
    : never,
) => Object.freeze(statuses);

/** Non-empty ordered values for Drizzle, with total union coverage enforced. */
export const WORK_OBLIGATION_STATUSES = defineWorkObligationStatuses([
  WORK_OBLIGATION_STATUS.UNASSIGNED,
  WORK_OBLIGATION_STATUS.AWAITING_ACKNOWLEDGEMENT,
  WORK_OBLIGATION_STATUS.ACTIVE,
  WORK_OBLIGATION_STATUS.COMPLETED,
  WORK_OBLIGATION_STATUS.CANCELLED,
]);

export const isWorkObligationStatus = (
  value: unknown,
): value is WorkObligationStatus =>
  typeof value === "string" &&
  WORK_OBLIGATION_STATUSES.some((status) => status === value);
