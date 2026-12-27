import {
  FLOW_SCHEDULE_FREQUENCIES,
  FLOW_STEP_KINDS,
  FLOW_TRIGGER_TYPES,
  type FlowRunStatus,
  type FlowRunStepStatus,
  type FlowScheduleFrequency,
  type FlowStepKind,
  type FlowTriggerType,
  isTerminalFlowRunStatus,
} from "@stll/api-contract";
import {
  AiActionIcon,
  ClockIcon,
  FilePlus2Icon,
  type LucideIcon,
  UploadIcon,
  UserCheckIcon,
  ZapIcon,
} from "@stll/ui/icons";

import type { TranslationKey } from "@/i18n/types";

export {
  FLOW_SCHEDULE_FREQUENCIES,
  FLOW_STEP_KINDS,
  FLOW_TRIGGER_TYPES,
  isTerminalFlowRunStatus,
};
export type {
  FlowRunStatus,
  FlowScheduleFrequency,
  FlowStepKind,
  FlowTriggerType,
};
export type FlowStepStatus = FlowRunStepStatus;

// -- Label + icon maps (typed against TranslationKey so a stale key fails
//    typecheck) --

export const FLOW_STEP_KIND_LABEL_KEYS = {
  ai: "flows.steps.ai",
  "review-gate": "flows.steps.reviewGate",
  "create-document": "flows.steps.createDocument",
} as const satisfies Record<FlowStepKind, TranslationKey>;

export const FLOW_STEP_KIND_ICONS = {
  ai: AiActionIcon,
  "review-gate": UserCheckIcon,
  "create-document": FilePlus2Icon,
} as const satisfies Record<FlowStepKind, LucideIcon>;

export const FLOW_STEP_KIND_HELP_KEYS = {
  ai: "flows.steps.aiHelp",
  "review-gate": "flows.steps.reviewGateHelp",
  "create-document": "flows.steps.createDocumentHelp",
} as const satisfies Record<FlowStepKind, TranslationKey>;

export const FLOW_TRIGGER_TYPE_LABEL_KEYS = {
  manual: "flows.trigger.manual",
  schedule: "flows.trigger.schedule",
  "file-upload": "flows.trigger.fileUpload",
} as const satisfies Record<FlowTriggerType, TranslationKey>;

export const FLOW_TRIGGER_TYPE_ICONS = {
  manual: ZapIcon,
  schedule: ClockIcon,
  "file-upload": UploadIcon,
} as const satisfies Record<FlowTriggerType, LucideIcon>;

export const FLOW_SCHEDULE_FREQUENCY_LABEL_KEYS = {
  daily: "flows.schedule.daily",
  weekly: "flows.schedule.weekly",
  monthly: "flows.schedule.monthly",
} as const satisfies Record<FlowScheduleFrequency, TranslationKey>;

export const FLOW_RUN_STATUS_LABEL_KEYS = {
  pending: "flows.status.pending",
  running: "flows.status.running",
  awaiting_review: "flows.status.awaitingReview",
  completed: "flows.status.completed",
  failed: "flows.status.failed",
  cancelled: "flows.status.cancelled",
} as const satisfies Record<FlowRunStatus, TranslationKey>;

export const FLOW_STEP_STATUS_LABEL_KEYS = {
  pending: "flows.status.pending",
  running: "flows.status.running",
  awaiting_review: "flows.status.awaitingReview",
  completed: "flows.status.completed",
  failed: "flows.status.failed",
  skipped: "flows.status.skipped",
} as const satisfies Record<FlowStepStatus, TranslationKey>;

// Shared status → token classes. Superset covering both run and step statuses
// so the badge renders any status. Uses the semantic option-* colour tokens
// (same palette as invoice-status-badge).
export const FLOW_STATUS_STYLES = {
  pending: "bg-muted text-muted-foreground",
  running: "bg-info/12 text-info-foreground",
  awaiting_review: "bg-warning/12 text-warning-foreground",
  completed: "bg-success/12 text-success-foreground",
  failed: "bg-destructive/12 text-destructive-foreground",
  cancelled: "bg-muted text-muted-foreground",
  skipped: "bg-muted text-muted-foreground",
} as const satisfies Record<FlowRunStatus | FlowStepStatus, string>;
