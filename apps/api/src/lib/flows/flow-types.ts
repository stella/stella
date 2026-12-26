import type {
  FlowScheduleFrequency,
  FlowStepKind,
  FlowTriggerType,
} from "@stll/api-contract";

export { FLOW_RUN_STATUSES, FLOW_RUN_STEP_STATUSES } from "@stll/api-contract";
export type {
  FlowRunStatus,
  FlowRunStepStatus,
  FlowStepKind,
} from "@stll/api-contract";

/**
 * The shapes stored in `flow_definitions`, `flow_runs` and `flow_run_steps`.
 * Nothing writes new rows; the types describe the ones that are kept.
 *
 * Unrelated to the extraction engine in `apps/api/src/lib/workflow/`.
 */

/** The most steps a stored definition holds. */
export const MAX_FLOW_STEPS = 20;

/** One node in a definition's linear step list. */
export type FlowStep =
  | { kind: "ai"; name: string; prompt: string; includeDocuments: boolean }
  | { kind: "review-gate"; name: string; instructions: string }
  | { kind: "create-document"; name: string; documentTitle: string };

type MissingFlowStepKind = Exclude<FlowStepKind, FlowStep["kind"]>;
type ExtraFlowStepKind = Exclude<FlowStep["kind"], FlowStepKind>;

true satisfies [MissingFlowStepKind, ExtraFlowStepKind] extends [never, never]
  ? true
  : never;

/** What a stored definition says starts it. Times are UTC. */
export type FlowTrigger =
  | { type: "manual" }
  | {
      type: "schedule";
      workspaceId: string;
      schedule: {
        frequency: FlowScheduleFrequency;
        hourUtc: number;
        dayOfWeek?: number | undefined;
        dayOfMonth?: number | undefined;
      };
    }
  | {
      type: "file-upload";
      workspaceIds: string[] | null;
      fileExtensions: string[] | null;
    };

type MissingFlowTriggerType = Exclude<FlowTriggerType, FlowTrigger["type"]>;
type ExtraFlowTriggerType = Exclude<FlowTrigger["type"], FlowTriggerType>;

true satisfies [MissingFlowTriggerType, ExtraFlowTriggerType] extends [
  never,
  never,
]
  ? true
  : never;

/** What initiated a stored run. */
export type FlowTriggerSource =
  | { type: "manual"; userId: string }
  | { type: "schedule" }
  | { type: "file-upload"; entityId: string };

type MissingFlowTriggerSourceType = Exclude<
  FlowTriggerType,
  FlowTriggerSource["type"]
>;
type ExtraFlowTriggerSourceType = Exclude<
  FlowTriggerSource["type"],
  FlowTriggerType
>;

true satisfies [
  MissingFlowTriggerSourceType,
  ExtraFlowTriggerSourceType,
] extends [never, never]
  ? true
  : never;

/** Per-step result, stored on the step row once it completed. */
export type FlowStepOutput =
  | { kind: "ai"; markdown: string }
  | {
      kind: "review-gate";
      decision: "approved" | "rejected";
      userId: string;
      note: string | null;
    }
  | { kind: "create-document"; entityId: string };

type MissingFlowStepOutputKind = Exclude<FlowStepKind, FlowStepOutput["kind"]>;
type ExtraFlowStepOutputKind = Exclude<FlowStepOutput["kind"], FlowStepKind>;

true satisfies [MissingFlowStepOutputKind, ExtraFlowStepOutputKind] extends [
  never,
  never,
]
  ? true
  : never;

/** Copy of the definition taken when a run started. */
export type FlowDefinitionSnapshot = {
  name: string;
  steps: FlowStep[];
};
