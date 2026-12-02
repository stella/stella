import * as v from "valibot";

import { aiRanOnSchema } from "./ai-execution";
import { TIME_ENTRY_SOURCES } from "./billing";
import { ENTITY_CONTEXT_REFERENCE_SCHEMA } from "./entity-reference";
import type {
  TimeEntry,
  TimeEntryListPage,
  TimeEntrySource,
  TimeEntryStatus,
  TimeEntrySuggestion,
  TimeEntrySuggestionDecision,
  TimeEntrySuggestionEvidence,
  TimeEntrySuggestionsResponse,
  TimeEntrySummary,
} from "./time-entry-types";

export type {
  TimeEntry,
  TimeEntryListPage,
  TimeEntrySource,
  TimeEntryStatus,
  TimeEntrySuggestion,
  TimeEntrySuggestionDecision,
  TimeEntrySuggestionEvidence,
  TimeEntrySuggestionsResponse,
  TimeEntrySummary,
} from "./time-entry-types";

export const TIME_ENTRY_RATE_REQUIRED_CODE = "time_entry_rate_required";

type UnknownRecord = Record<string, unknown> & {
  actions?: unknown;
  activeMinutes?: unknown;
  activityCode?: unknown;
  billable?: unknown;
  billedMinutes?: unknown;
  createdAt?: unknown;
  currency?: unknown;
  daily?: unknown;
  date?: unknown;
  dateWorked?: unknown;
  deleted?: unknown;
  durationMinutes?: unknown;
  email?: unknown;
  endedAt?: unknown;
  entryCount?: unknown;
  entryIds?: unknown;
  evidence?: unknown;
  fingerprint?: unknown;
  id?: unknown;
  image?: unknown;
  invoiceNarrative?: unknown;
  items?: unknown;
  limit?: unknown;
  members?: unknown;
  messageCount?: unknown;
  name?: unknown;
  narrative?: unknown;
  narrativeLanguage?: unknown;
  nextCursor?: unknown;
  noCharge?: unknown;
  rateAtEntry?: unknown;
  resourceType?: unknown;
  scope?: unknown;
  signalCount?: unknown;
  source?: unknown;
  splitGroupId?: unknown;
  startedAt?: unknown;
  status?: unknown;
  taskCode?: unknown;
  timeEntryId?: unknown;
  timerStartedAt?: unknown;
  timerStoppedAt?: unknown;
  timezoneId?: unknown;
  title?: unknown;
  totalMinutes?: unknown;
  totalTeamMinutes?: unknown;
  type?: unknown;
  updated?: unknown;
  updatedAt?: unknown;
  userId?: unknown;
  userName?: unknown;
  viewerTotalMinutes?: unknown;
  workItemId?: unknown;
  workItemReference?: unknown;
};

const isRecord = (input: unknown): input is UnknownRecord =>
  typeof input === "object" && input !== null && !Array.isArray(input);

const isNullableString = (input: unknown): input is string | null =>
  input === null || typeof input === "string";

const isInteger = (input: unknown): input is number =>
  typeof input === "number" && Number.isInteger(input);

const isTimeEntryStatus = (input: unknown): input is TimeEntryStatus =>
  input === "draft" ||
  input === "submitted" ||
  input === "approved" ||
  input === "billed" ||
  input === "written_off";

const isTimeEntrySource = (input: unknown): input is TimeEntrySource =>
  TIME_ENTRY_SOURCES.some((source) => source === input);

const isStringArray = (input: unknown): input is string[] =>
  Array.isArray(input) && input.every((item) => typeof item === "string");

const parseContextReference = (
  workItemId: string | null,
  referenceInput: unknown,
) => {
  let wireReference = referenceInput;
  if (wireReference === undefined) {
    wireReference =
      workItemId === null ? null : { type: "available", id: workItemId };
  }
  // A rolling deployment can still serve the preceding additive wire contract.
  const reference = v.safeParse(ENTITY_CONTEXT_REFERENCE_SCHEMA, wireReference);
  if (
    !reference.success ||
    (reference.output?.type === "available" &&
      reference.output.id !== workItemId) ||
    (reference.output?.type !== "available" && workItemId !== null)
  ) {
    return { valid: false } as const;
  }
  return { valid: true, reference: reference.output } as const;
};

const parseTimeEntry = (input: unknown): TimeEntry | null => {
  if (
    !isRecord(input) ||
    !isNullableString(input.activityCode) ||
    typeof input.billable !== "boolean" ||
    !isInteger(input.billedMinutes) ||
    typeof input.createdAt !== "string" ||
    typeof input.currency !== "string" ||
    typeof input.dateWorked !== "string" ||
    !isInteger(input.durationMinutes) ||
    typeof input.id !== "string" ||
    !isNullableString(input.invoiceNarrative) ||
    typeof input.narrative !== "string" ||
    !isNullableString(input.narrativeLanguage) ||
    typeof input.noCharge !== "boolean" ||
    (input.rateAtEntry !== null && !isInteger(input.rateAtEntry)) ||
    !isNullableString(input["returnComment"]) ||
    !isTimeEntrySource(input.source) ||
    !isTimeEntryStatus(input.status) ||
    !isNullableString(input.taskCode) ||
    !isNullableString(input.timerStartedAt) ||
    !isNullableString(input.timerStoppedAt) ||
    typeof input.timezoneId !== "string" ||
    !isNullableString(input.updatedAt) ||
    !isNullableString(input.userId) ||
    !isNullableString(input.userName) ||
    !isNullableString(input.workItemId)
  ) {
    return null;
  }
  const reference = parseContextReference(
    input.workItemId,
    input.workItemReference,
  );
  if (!reference.valid) {
    return null;
  }
  return {
    activityCode: input.activityCode,
    billable: input.billable,
    billedMinutes: input.billedMinutes,
    createdAt: input.createdAt,
    currency: input.currency,
    dateWorked: input.dateWorked,
    durationMinutes: input.durationMinutes,
    id: input.id,
    invoiceNarrative: input.invoiceNarrative,
    narrative: input.narrative,
    narrativeLanguage: input.narrativeLanguage,
    noCharge: input.noCharge,
    rateAtEntry: input.rateAtEntry,
    returnComment: input["returnComment"],
    source: input.source,
    status: input.status,
    taskCode: input.taskCode,
    timerStartedAt: input.timerStartedAt,
    timerStoppedAt: input.timerStoppedAt,
    timezoneId: input.timezoneId,
    updatedAt: input.updatedAt,
    userId: input.userId,
    userName: input.userName,
    workItemId: input.workItemId,
    workItemReference: reference.reference,
  };
};

export const parseTimeEntryListPage = (
  input: unknown,
): TimeEntryListPage | null => {
  if (
    !isRecord(input) ||
    !Array.isArray(input.items) ||
    !isInteger(input.limit) ||
    !isNullableString(input.nextCursor)
  ) {
    return null;
  }
  const items: TimeEntry[] = [];
  for (const item of input.items) {
    const parsed = parseTimeEntry(item);
    if (parsed === null) {
      return null;
    }
    items.push(parsed);
  }
  return { items, limit: input.limit, nextCursor: input.nextCursor };
};

const parsePersonalSummary = (
  input: UnknownRecord,
): TimeEntrySummary | null => {
  if (
    input.scope !== "personal" ||
    !isInteger(input.billedMinutes) ||
    !isInteger(input.entryCount) ||
    !isInteger(input.totalMinutes)
  ) {
    return null;
  }
  return {
    billedMinutes: input.billedMinutes,
    entryCount: input.entryCount,
    scope: "personal",
    totalMinutes: input.totalMinutes,
  };
};

const parseTeamSummary = (input: UnknownRecord): TimeEntrySummary | null => {
  if (
    input.scope !== "team" ||
    !Array.isArray(input.members) ||
    !isInteger(input.totalTeamMinutes) ||
    !isInteger(input.viewerTotalMinutes)
  ) {
    return null;
  }
  const members: Extract<TimeEntrySummary, { scope: "team" }>["members"] = [];
  for (const member of input.members) {
    if (
      !isRecord(member) ||
      !Array.isArray(member.daily) ||
      typeof member.email !== "string" ||
      !isNullableString(member.image) ||
      typeof member.name !== "string" ||
      typeof member.userId !== "string"
    ) {
      return null;
    }
    const daily: { dateWorked: string; totalMinutes: number }[] = [];
    for (const day of member.daily) {
      if (
        !isRecord(day) ||
        typeof day.dateWorked !== "string" ||
        !isInteger(day.totalMinutes)
      ) {
        return null;
      }
      daily.push({
        dateWorked: day.dateWorked,
        totalMinutes: day.totalMinutes,
      });
    }
    members.push({
      daily,
      email: member.email,
      image: member.image,
      name: member.name,
      userId: member.userId,
    });
  }
  return {
    members,
    scope: "team",
    totalTeamMinutes: input.totalTeamMinutes,
    viewerTotalMinutes: input.viewerTotalMinutes,
  };
};

export const parseTimeEntrySummary = (
  input: unknown,
): TimeEntrySummary | null => {
  if (!isRecord(input)) {
    return null;
  }
  return input.scope === "personal"
    ? parsePersonalSummary(input)
    : parseTeamSummary(input);
};

export const parseTimeEntryIdResponse = (input: unknown) =>
  isRecord(input) && typeof input.id === "string" ? { id: input.id } : null;

export const parseTimeEntryDeleteResponse = (input: unknown) =>
  isRecord(input) && typeof input.deleted === "boolean"
    ? { deleted: input.deleted }
    : null;

export const parseTimerStartResponse = (input: unknown) =>
  isRecord(input) &&
  typeof input.id === "string" &&
  (input.timerStartedAt === undefined ||
    typeof input.timerStartedAt === "string")
    ? { id: input.id, timerStartedAt: input.timerStartedAt }
    : null;

export const parseTimerStopResponse = (input: unknown) =>
  isRecord(input) &&
  typeof input.id === "string" &&
  isInteger(input.billedMinutes) &&
  isInteger(input.durationMinutes)
    ? {
        billedMinutes: input.billedMinutes,
        durationMinutes: input.durationMinutes,
        id: input.id,
      }
    : null;

export const parseTimeEntryUpdatedResponse = (input: unknown) =>
  isRecord(input) && isInteger(input.updated)
    ? { updated: input.updated }
    : null;

export const parseTimeEntrySplitResponse = (input: unknown) => {
  if (
    !isRecord(input) ||
    !Array.isArray(input.entryIds) ||
    !input.entryIds.every((id) => typeof id === "string") ||
    typeof input.splitGroupId !== "string"
  ) {
    return null;
  }
  return { entryIds: input.entryIds, splitGroupId: input.splitGroupId };
};

export const parsePolishedTimeEntryNarrativeResponse = (input: unknown) => {
  if (!isRecord(input) || typeof input.narrative !== "string") {
    return null;
  }
  // Every owned action's answer says where it ran.
  const ranOn = v.safeParse(aiRanOnSchema, input["ranOn"]);
  if (!ranOn.success) {
    return null;
  }
  return { narrative: input.narrative, ranOn: ranOn.output };
};

export const parseTimeEntrySuggestionEvidence = (
  input: unknown,
): TimeEntrySuggestionEvidence | null => {
  if (!isRecord(input) || typeof input.id !== "string") {
    return null;
  }
  if (!Array.isArray(input["signals"])) {
    return null;
  }
  const signals: TimeEntrySuggestionEvidence["signals"] = [];
  for (const signal of input["signals"]) {
    if (!isRecord(signal)) {
      return null;
    }
    const { source } = signal;
    if (
      (source !== "chat_message" && source !== "audit_log") ||
      typeof signal["resourceId"] !== "string" ||
      typeof signal["timestamp"] !== "string"
    ) {
      return null;
    }
    signals.push({
      source,
      resourceId: signal["resourceId"],
      timestamp: signal["timestamp"],
    });
  }
  if (input.type === "chat_thread") {
    return typeof input.title === "string" && isInteger(input.messageCount)
      ? {
          type: "chat_thread",
          id: input.id,
          title: input.title,
          messageCount: input.messageCount,
          signals,
        }
      : null;
  }
  if (input.type === "resource") {
    return typeof input.resourceType === "string" &&
      isNullableString(input.name) &&
      isStringArray(input.actions)
      ? {
          type: "resource",
          id: input.id,
          resourceType: input.resourceType,
          name: input.name,
          actions: input.actions,
          signals,
        }
      : null;
  }
  return null;
};

const parseTimeEntrySuggestion = (
  input: unknown,
): TimeEntrySuggestion | null => {
  if (
    !isRecord(input) ||
    typeof input.fingerprint !== "string" ||
    typeof input.startedAt !== "string" ||
    typeof input.endedAt !== "string" ||
    !isInteger(input.durationMinutes) ||
    !isInteger(input["engagedMinutes"]) ||
    typeof input["alreadyCovered"] !== "boolean" ||
    typeof input["billableByDefault"] !== "boolean" ||
    !isInteger(input.signalCount) ||
    !Array.isArray(input.evidence)
  ) {
    return null;
  }
  const evidence: TimeEntrySuggestionEvidence[] = [];
  for (const item of input.evidence) {
    const parsed = parseTimeEntrySuggestionEvidence(item);
    if (parsed === null) {
      return null;
    }
    evidence.push(parsed);
  }
  return {
    fingerprint: input.fingerprint,
    startedAt: input.startedAt,
    endedAt: input.endedAt,
    durationMinutes: input.durationMinutes,
    engagedMinutes: input["engagedMinutes"],
    alreadyCovered: input["alreadyCovered"],
    billableByDefault: input["billableByDefault"],
    signalCount: input.signalCount,
    evidence,
  };
};

export const parseTimeEntrySuggestionsResponse = (
  input: unknown,
): TimeEntrySuggestionsResponse | null => {
  if (
    !isRecord(input) ||
    typeof input.date !== "string" ||
    !isInteger(input.activeMinutes) ||
    !isInteger(input["loggedMinutes"]) ||
    !Array.isArray(input.items)
  ) {
    return null;
  }
  const items: TimeEntrySuggestion[] = [];
  for (const item of input.items) {
    const parsed = parseTimeEntrySuggestion(item);
    if (parsed === null) {
      return null;
    }
    items.push(parsed);
  }
  return {
    date: input.date,
    activeMinutes: input.activeMinutes,
    loggedMinutes: input["loggedMinutes"],
    items,
  };
};

export const parseTimeEntrySuggestionDecision = (
  input: unknown,
): TimeEntrySuggestionDecision | null =>
  isRecord(input) &&
  typeof input.fingerprint === "string" &&
  (input.status === "accepted" || input.status === "dismissed") &&
  isNullableString(input.timeEntryId)
    ? {
        fingerprint: input.fingerprint,
        status: input.status,
        timeEntryId: input.timeEntryId,
      }
    : null;

/** Why the API refuses to approve, or return to draft, one time entry. */
export const TIME_APPROVAL_REFUSALS = [
  "not_found",
  "not_approver",
  "not_submitted",
  "wrong_status",
  "running_timer",
  "unpriced",
  "time_period_locked",
  "invalid_entry",
] as const;

export type TimeApprovalRefusal = (typeof TIME_APPROVAL_REFUSALS)[number];

/**
 * Why the API refuses to return one time entry to draft: the approval
 * refusals a return can reach. Returning never prices, so never `unpriced`.
 */
export const TIME_RETURN_REFUSALS = [
  "not_found",
  "not_approver",
  "not_submitted",
  "wrong_status",
  "running_timer",
  "time_period_locked",
  "invalid_entry",
] as const satisfies readonly TimeApprovalRefusal[];

export type TimeReturnRefusal = (typeof TIME_RETURN_REFUSALS)[number];

const timeApprovalBatchSchema = v.object({
  results: v.array(
    v.variant("status", [
      v.object({ id: v.string(), status: v.literal("approved") }),
      v.object({
        id: v.string(),
        status: v.literal("refused"),
        reason: v.picklist(TIME_APPROVAL_REFUSALS),
      }),
    ]),
  ),
});

/** One outcome per requested id: approved, or refused with its reason. */
export const parseTimeApprovalBatch = (input: unknown) => {
  const parsed = v.safeParse(timeApprovalBatchSchema, input);
  return parsed.success ? parsed.output : null;
};

/** Why the API refuses to submit one draft for review. */
export const TIME_SUBMIT_REFUSALS = [
  "not_found",
  "wrong_status",
  "running_timer",
  "unpriced",
  "narrative_required",
  "time_period_locked",
  "invalid_entry",
] as const;

export type TimeSubmitRefusal = (typeof TIME_SUBMIT_REFUSALS)[number];

const timeSubmitBatchSchema = v.object({
  results: v.array(
    v.variant("status", [
      v.object({
        id: v.string(),
        status: v.picklist(["submitted", "approved"]),
      }),
      v.object({
        id: v.string(),
        status: v.literal("refused"),
        reason: v.picklist(TIME_SUBMIT_REFUSALS),
      }),
    ]),
  ),
});

/** One outcome per draft in the range: submitted, approved, or refused. */
export const parseTimeSubmitBatch = (input: unknown) => {
  const parsed = v.safeParse(timeSubmitBatchSchema, input);
  return parsed.success ? parsed.output : null;
};

const timeReturnBatchSchema = v.object({
  results: v.array(
    v.variant("status", [
      v.object({ id: v.string(), status: v.literal("returned") }),
      v.object({
        id: v.string(),
        status: v.literal("refused"),
        reason: v.picklist(TIME_RETURN_REFUSALS),
      }),
    ]),
  ),
});

/** One outcome per requested id: returned to draft, or refused with its reason. */
export const parseTimeReturnBatch = (input: unknown) => {
  const parsed = v.safeParse(timeReturnBatchSchema, input);
  return parsed.success ? parsed.output : null;
};
