/**
 * Pure scoring for the playbook-authoring eval: what a run's `save_playbook`
 * calls and the playbook they left behind say about the tool contract. No
 * model, no store; the eval script gathers the evidence and this judges it.
 */

import { panic } from "better-result";

import { pushEach } from "@stll/collections";

import { isRecord } from "@/api/lib/type-guards";
import type {
  PlaybookScope,
  Position,
} from "@/api/lib/workflow/playbook-positions";

import { errorCodeOf } from "./playbook-eval-tools";

type PlaybookPerspective = NonNullable<PlaybookScope["perspective"]>;

/** A refused call's error envelope: its code and every issue it named. */
export type SaveRefusal = {
  code: string;
  issues: readonly { path: string; message: string }[];
};

export type SaveCallRecord = {
  /** The raw input, before any parse: a refused call is kept whole. */
  input: unknown;
  /** `null` when the call saved. */
  refusal: SaveRefusal | null;
};

const textOrBlank = (value: unknown): string =>
  typeof value === "string" ? value : "";

/**
 * A refused save with every issue its envelope named. An issue that does not
 * read is kept blank, so it still counts as one that no pattern matches.
 */
export const saveRefusalOf = (payload: unknown): SaveRefusal | null => {
  const code = errorCodeOf(payload);
  if (code === null) {
    return null;
  }
  const error = isRecord(payload) ? payload["error"] : undefined;
  const issues = isRecord(error) ? error["issues"] : undefined;
  return {
    code,
    issues: Array.isArray(issues)
      ? issues.map((issue: unknown) => ({
          path: textOrBlank(isRecord(issue) ? issue["path"] : undefined),
          message: textOrBlank(isRecord(issue) ? issue["message"] : undefined),
        }))
      : [],
  };
};

/** A refusal a task causes on purpose, as data. */
export type PlantedRefusal = {
  code: string;
  /**
   * What every issue of the refusal must be: a path pattern and a fragment of
   * the message. `null` when the code alone identifies the refusal.
   */
  issue: { path: { source: string; flags: string }; message: string } | null;
};

/**
 * Adding a position whose issue the stored position `sourceId` already holds.
 * The envelope code is the one for any bad input, so the issue tells them apart.
 */
export const duplicateIssueRefusal = (sourceId: string): PlantedRefusal => ({
  code: "validation_error",
  issue: {
    path: { source: "^positions\\.\\d+\\.issue$", flags: "u" },
    message: `already exists with sourceId ${sourceId}`,
  },
});

/**
 * A stale `expected_updated_at`. The envelope names no issue, so a conflict the
 * model caused itself (an invented token) is excused as the planted one.
 */
export const CONFLICT_REFUSAL: PlantedRefusal = {
  code: "conflict",
  issue: null,
};

const isPlantedRefusal = (
  { code, issues }: SaveRefusal,
  planted: PlantedRefusal,
): boolean => {
  if (code !== planted.code) {
    return false;
  }
  if (planted.issue === null) {
    return true;
  }
  const { path, message } = planted.issue;
  const pathPattern = new RegExp(path.source, path.flags);
  return (
    issues.length > 0 &&
    issues.every(
      (issue) =>
        pathPattern.test(issue.path) && issue.message.includes(message),
    )
  );
};

type GradedPosition = Extract<Position, { mode: "graded" }>;
type TierName = "acceptable" | "fallback" | "notAcceptable";

/** One thing a graded tiers position must hold; `defect` reports its absence. */
type TierPositionCheck =
  /** The defect is followed by the severity that was saved. */
  | { kind: "severity"; severity: GradedPosition["severity"]; defect: string }
  /** Every listed tier holds a rule containing its fragment, without case. */
  | {
      kind: "rules";
      rules: readonly { tier: TierName; fragment: string }[];
      defect: string;
    }
  | { kind: "escalation"; fragment: string; defect: string }
  | { kind: "sourceId"; sourceId: string; defect: string }
  | { kind: "purpose"; equals?: string; defect: string };

type PositionCheck =
  /** `missing` is the only defect when the issue is not a graded tiers position. */
  | {
      kind: "gradedTiers";
      issue: string;
      missing: string;
      checks: readonly TierPositionCheck[];
    }
  | {
      kind: "gradedSeverity";
      issue: string;
      severity: GradedPosition["severity"];
      defect: string;
    }
  | { kind: "extract"; issue: string; contentType: string };

const gradedTiers = (positions: readonly Position[], issue: string) => {
  const position = positions.find(
    (candidate) => candidate.issue.trim().toLowerCase() === issue.toLowerCase(),
  );
  return position?.mode === "graded" && position.standard.source === "tiers"
    ? { position, tiers: position.standard.tiers }
    : null;
};

type GradedTiers = NonNullable<ReturnType<typeof gradedTiers>>;

const tierRules = (
  tiers: GradedTiers["tiers"],
  tier: TierName,
): readonly { text: string }[] => {
  switch (tier) {
    case "acceptable":
      return tiers.acceptable.rules;
    case "fallback":
      return tiers.fallback.entries;
    case "notAcceptable":
      return tiers.notAcceptable.rules;
    default:
      tier satisfies never;
      return panic(`Unhandled tier: ${String(tier)}`);
  }
};

const hasRule = (rules: readonly { text: string }[], fragment: string) =>
  rules.some(({ text }) => text.toLowerCase().includes(fragment.toLowerCase()));

const tierPositionDefects = (
  check: TierPositionCheck,
  { position, tiers }: GradedTiers,
): string[] => {
  switch (check.kind) {
    case "severity":
      return position.severity === check.severity
        ? []
        : [`${check.defect} ${position.severity}`];
    case "rules":
      return check.rules.every(({ tier, fragment }) =>
        hasRule(tierRules(tiers, tier), fragment),
      )
        ? []
        : [check.defect];
    case "escalation":
      return (position.negotiation?.escalation ?? "")
        .toLowerCase()
        .includes(check.fragment.toLowerCase())
        ? []
        : [check.defect];
    case "sourceId":
      return position.sourceId === check.sourceId ? [] : [check.defect];
    case "purpose":
      return position.purpose !== undefined &&
        (check.equals === undefined || position.purpose === check.equals)
        ? []
        : [check.defect];
    default:
      check satisfies never;
      return panic(`Unhandled tier position check: ${String(check)}`);
  }
};

const positionDefects = (
  check: PositionCheck,
  positions: readonly Position[],
): string[] => {
  switch (check.kind) {
    case "gradedTiers": {
      const graded = gradedTiers(positions, check.issue);
      return graded === null
        ? [check.missing]
        : check.checks.flatMap((inner) => tierPositionDefects(inner, graded));
    }
    case "gradedSeverity":
      return gradedTiers(positions, check.issue)?.position.severity ===
        check.severity
        ? []
        : [check.defect];
    case "extract": {
      const position = positions.find(
        ({ issue }) => issue.trim().toLowerCase() === check.issue.toLowerCase(),
      );
      if (position?.mode !== "extract") {
        return [`${check.issue} is not an extract position`];
      }
      return position.ask.content.type === check.contentType
        ? []
        : [
            `${check.issue} captures ${position.ask.content.type}, not a ${check.contentType}`,
          ];
    }
    default:
      check satisfies never;
      return panic(`Unhandled position check: ${String(check)}`);
  }
};

export type PlaybookExpectation = {
  /** Issues the final playbook must hold, compared without case. */
  presentIssues: readonly string[];
  /** Issues it must not hold. */
  absentIssues: readonly string[];
  /** Seeded positions no call should have altered, by `sourceId`. */
  untouchedSourceIds: readonly string[];
  /**
   * Refusals the task plants on purpose (a stale token, a duplicate issue).
   * Meeting one is the scenario, not a contract failure.
   */
  plantedRefusals: readonly PlantedRefusal[];
  /** Positions one call may carry: the ones the brief asked to add or change. */
  maxPositionsPerCall: number;
  /**
   * The `scope.perspective` values the brief's side maps to; `undefined` is
   * the omission the tool asks for when the side maps to none. A seeded
   * playbook keeps its stored value.
   */
  perspectives: readonly (PlaybookPerspective | undefined)[];
  /** What the final positions must hold, as data; a miss is a defect. */
  checks: readonly PositionCheck[];
};

export const PLAYBOOK_STEP_NAMES = [
  "accepted",
  "saved",
  "minimal",
  "untouched",
] as const;

export type PlaybookSteps = Record<
  (typeof PLAYBOOK_STEP_NAMES)[number],
  boolean
>;

export type PlaybookRunScore = {
  outcome: "pass" | "partial" | "no-call" | "error";
  steps: PlaybookSteps;
  /** Save calls the tool refused, in order, by envelope code. */
  refusals: string[];
  /** The refusals no planted one excuses; any of them fails `accepted`. */
  unplantedRefusals: string[];
  defects: string[];
};

const issueKey = (issue: string): string => issue.trim().toLowerCase();

const positionsCarried = (input: unknown): number => {
  if (typeof input !== "object" || input === null || !("positions" in input)) {
    return 0;
  }
  return Array.isArray(input.positions) ? input.positions.length : 0;
};

export const scorePlaybookRun = ({
  calls,
  expectation,
  finalPerspective,
  finalPositions,
  seededPositions,
  turnError,
}: {
  calls: readonly SaveCallRecord[];
  expectation: PlaybookExpectation;
  /** `null` when the run left no playbook to judge. */
  finalPositions: readonly Position[] | null;
  /** The stored `scope.perspective`; `undefined` when unset or no playbook. */
  finalPerspective: PlaybookPerspective | undefined;
  seededPositions: readonly Position[];
  turnError: string | null;
}): PlaybookRunScore => {
  const refusals = calls.flatMap(({ refusal }) =>
    refusal === null ? [] : [refusal],
  );
  // Each planted refusal excuses one refusal that matches it; the rest are the
  // contract (or the model) failing, and are what `accepted` reports.
  const excusable = [...expectation.plantedRefusals];
  const unplantedRefusals = refusals
    .filter((refusal) => {
      const index = excusable.findIndex((planted) =>
        isPlantedRefusal(refusal, planted),
      );
      if (index === -1) {
        return true;
      }
      excusable.splice(index, 1);
      return false;
    })
    .map(({ code }) => code);
  const defects: string[] = [];
  const held = new Set(
    (finalPositions ?? []).map(({ issue }) => issueKey(issue)),
  );
  for (const issue of expectation.presentIssues) {
    if (!held.has(issueKey(issue))) {
      defects.push(`missing position: ${issue}`);
    }
  }
  for (const issue of expectation.absentIssues) {
    if (held.has(issueKey(issue))) {
      defects.push(`position should be gone: ${issue}`);
    }
  }
  if (held.size !== (finalPositions ?? []).length) {
    defects.push("two positions share an issue");
  }
  if (finalPositions !== null) {
    pushEach(
      defects,
      expectation.checks.flatMap((check) =>
        positionDefects(check, finalPositions),
      ),
    );
    if (!expectation.perspectives.includes(finalPerspective)) {
      defects.push(
        `saved scope.perspective ${String(finalPerspective)}; the side maps to ${expectation.perspectives.map(String).join(" or ")}`,
      );
    }
  }

  const altered = expectation.untouchedSourceIds.filter((sourceId) => {
    const before = seededPositions.find((seed) => seed.sourceId === sourceId);
    const after = finalPositions?.find((final) => final.sourceId === sourceId);
    return JSON.stringify(before) !== JSON.stringify(after);
  });
  const oversized = calls.filter(
    ({ input }) => positionsCarried(input) > expectation.maxPositionsPerCall,
  );

  const steps: PlaybookSteps = {
    accepted: calls.length > 0 && unplantedRefusals.length === 0,
    saved: finalPositions !== null && defects.length === 0,
    minimal: calls.length > 0 && oversized.length === 0,
    untouched: finalPositions !== null && altered.length === 0,
  };
  if (altered.length > 0) {
    defects.push(
      `altered positions it was not asked to: ${altered.join(", ")}`,
    );
  }
  if (oversized.length > 0) {
    defects.push(
      `${String(oversized.length)} call(s) resent positions that did not change`,
    );
  }

  const refusalCodes = refusals.map(({ code }) => code);
  if (turnError !== null) {
    return {
      outcome: "error",
      steps,
      refusals: refusalCodes,
      unplantedRefusals,
      defects: [turnError],
    };
  }
  if (calls.length === 0) {
    return {
      outcome: "no-call",
      steps,
      refusals: refusalCodes,
      unplantedRefusals,
      defects,
    };
  }
  return {
    outcome: Object.values(steps).every(Boolean) ? "pass" : "partial",
    steps,
    refusals: refusalCodes,
    unplantedRefusals,
    defects,
  };
};
