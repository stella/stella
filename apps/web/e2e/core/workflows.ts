import { accessArea } from "./areas/access";
import type { WorkflowArea } from "./areas/area";
import { chatArea } from "./areas/chat";
import { contactsArea } from "./areas/contacts";
import { documentsArea } from "./areas/documents";
import { emailArea } from "./areas/email";
import { legalArea } from "./areas/legal";
import { mattersArea } from "./areas/matters";
import { moneyArea } from "./areas/money";
import {
  EVIDENCE_ANNOTATION,
  MOCK_ANNOTATION,
  OVERLAPPING_READ_ANNOTATION,
  SCREEN_ANNOTATION,
  UNREAD_ANSWER_ANNOTATION,
  type WorkflowSequence,
} from "./evidence";

/**
 * One stable id per user-visible outcome, independent of Playwright titles.
 * Each area registers its own journeys in `areas/`.
 */
export const CORE_WORKFLOW = {
  ...accessArea.tags,
  ...chatArea.tags,
  ...contactsArea.tags,
  ...documentsArea.tags,
  ...emailArea.tags,
  ...legalArea.tags,
  ...mattersArea.tags,
  ...moneyArea.tags,
} as const;

export type WorkflowTag = (typeof CORE_WORKFLOW)[keyof typeof CORE_WORKFLOW];

// Ordered subsequences: setup reads cannot satisfy a post-write requirement.
// Poll retries and unrelated requests need not be counted.
export const REQUIRED_EVIDENCE = {
  ...accessArea.required,
  ...chatArea.required,
  ...contactsArea.required,
  ...documentsArea.required,
  ...emailArea.required,
  ...legalArea.required,
  ...mattersArea.required,
  ...moneyArea.required,
} as const satisfies Record<WorkflowTag, WorkflowSequence>;

const areas: readonly WorkflowArea[] = [
  accessArea,
  chatArea,
  contactsArea,
  documentsArea,
  emailArea,
  legalArea,
  mattersArea,
  moneyArea,
];

/** What each journey claims to cover beyond its writes, by tag. */
export const JOURNEY_COVERS = new Map(
  areas.flatMap(({ covers }) => Object.entries(covers ?? {})),
);

/** Every note a passing journey leaves, evidence first and in order. */
export const requiredAnnotations = (tag: WorkflowTag) => [
  ...REQUIRED_EVIDENCE[tag].map((description) => ({
    type: EVIDENCE_ANNOTATION,
    description,
  })),
  ...(JOURNEY_COVERS.get(tag)?.screens ?? []).map((description) => ({
    type: SCREEN_ANNOTATION,
    description,
  })),
];

type WorkflowAnnotation = { type: string; description?: string | undefined };

const evidenceFailures = (
  tag: WorkflowTag,
  annotations: readonly WorkflowAnnotation[],
) => {
  const required = REQUIRED_EVIDENCE[tag];
  let next = 0;
  let overlapped = false;
  for (const { type, description } of annotations) {
    if (type === MOCK_ANNOTATION) {
      return [`${tag} supplied a mocked response`];
    }
    if (description === undefined || description !== required.at(next)) {
      continue;
    }
    if (type === EVIDENCE_ANNOTATION) {
      next += 1;
      overlapped = false;
    } else if (type === OVERLAPPING_READ_ANNOTATION) {
      overlapped = true;
    }
  }
  const missing = required.slice(next);
  const [first] = missing;
  if (first === undefined) {
    return [];
  }
  const reason = overlapped
    ? `; each ${first} read overlapped a write or navigation in the browser`
    : "";
  const unread = annotations
    .filter(({ type }) => type === UNREAD_ANSWER_ANNOTATION)
    .map(({ description }) => description);
  const lost =
    unread.length > 0
      ? `; the browser's answer could not be read: ${unread.join(", ")}`
      : "";
  return [
    `${tag} missing ordered evidence: ${missing.join(", ")}${reason}${lost}`,
  ];
};

const screenFailures = (
  tag: WorkflowTag,
  annotations: readonly WorkflowAnnotation[],
) => {
  const opened = new Set(
    annotations
      .filter(({ type }) => type === SCREEN_ANNOTATION)
      .map(({ description }) => description),
  );
  const missing = (JOURNEY_COVERS.get(tag)?.screens ?? []).filter(
    (screen) => !opened.has(screen),
  );
  return missing.length === 0
    ? []
    : [`${tag} never opened a screen it covers: ${missing.join(", ")}`];
};

const journeyFailures = (
  tag: WorkflowTag,
  annotations: readonly WorkflowAnnotation[],
) => [
  ...evidenceFailures(tag, annotations),
  ...screenFailures(tag, annotations),
];

/** What a journey that just ran did not show, for the test to report itself. */
export const missingEvidence = ({
  tags,
  annotations,
}: {
  tags: readonly string[];
  annotations: readonly WorkflowAnnotation[];
}) =>
  Object.values(CORE_WORKFLOW)
    .filter((tag) => tags.includes(tag))
    .flatMap((tag) => journeyFailures(tag, annotations));

/** A test as Playwright reports it, with only what a verdict reads. */
export type WorkflowRun = {
  title?: string | undefined;
  tags: readonly string[];
  expectedStatus: string;
  results: readonly {
    status: string;
    annotations: readonly WorkflowAnnotation[];
  }[];
};

export const WORKFLOW_OUTCOME = {
  passed: "passed",
  failed: "failed",
  notRun: "not-run",
} as const;

type WorkflowOutcome = (typeof WORKFLOW_OUTCOME)[keyof typeof WORKFLOW_OUTCOME];

export const FIRST_ATTEMPT = {
  passed: "passed",
  failed: "failed",
  /** No test, or one the run never started. */
  missing: "missing",
  skipped: "skipped",
  retried: "retried",
  /** More than one test where one is expected. */
  duplicate: "duplicate",
} as const;

export type FirstAttempt = (typeof FIRST_ATTEMPT)[keyof typeof FIRST_ATTEMPT];

/** How the one test expected in `runs` did: only a first attempt can pass. */
export const firstAttempt = (runs: readonly WorkflowRun[]): FirstAttempt => {
  if (runs.length > 1) {
    return FIRST_ATTEMPT.duplicate;
  }
  const run = runs.at(0);
  const result = run?.results.at(0);
  if (run === undefined || result === undefined) {
    return FIRST_ATTEMPT.missing;
  }
  if (result.status === "skipped") {
    return FIRST_ATTEMPT.skipped;
  }
  if (run.results.length > 1) {
    return FIRST_ATTEMPT.retried;
  }
  return run.expectedStatus === "passed" && result.status === "passed"
    ? FIRST_ATTEMPT.passed
    : FIRST_ATTEMPT.failed;
};

const OUTCOME_OF_ATTEMPT = {
  passed: WORKFLOW_OUTCOME.passed,
  failed: WORKFLOW_OUTCOME.failed,
  missing: WORKFLOW_OUTCOME.notRun,
  skipped: WORKFLOW_OUTCOME.notRun,
  retried: WORKFLOW_OUTCOME.failed,
  duplicate: WORKFLOW_OUTCOME.failed,
} as const satisfies Record<FirstAttempt, WorkflowOutcome>;

export type WorkflowVerdict = {
  tag: WorkflowTag;
  outcome: WorkflowOutcome;
  failures: string[];
};

const workflowVerdict = (
  tag: WorkflowTag,
  runs: readonly WorkflowRun[],
): WorkflowVerdict => {
  const matches = runs.filter((run) => run.tags.includes(tag));
  const attempt = firstAttempt(matches);
  if (attempt !== FIRST_ATTEMPT.passed) {
    return {
      tag,
      outcome: OUTCOME_OF_ATTEMPT[attempt],
      failures: [
        matches.length === 1
          ? `${tag} must pass on its first and only attempt`
          : `${tag} matched ${matches.length} tests, expected one`,
      ],
    };
  }
  const failures = matches.flatMap(({ results }) =>
    results.flatMap(({ annotations }) => journeyFailures(tag, annotations)),
  );
  return {
    tag,
    outcome:
      failures.length === 0 ? WORKFLOW_OUTCOME.passed : WORKFLOW_OUTCOME.failed,
    failures,
  };
};

export const workflowVerdicts = (runs: readonly WorkflowRun[]) =>
  Object.values(CORE_WORKFLOW).map((tag) => workflowVerdict(tag, runs));

/** Tests that carry no registered workflow tag, or more than one. */
export const unregisteredWorkflows = (runs: readonly WorkflowRun[]) => {
  const failures: string[] = [];
  for (const run of runs) {
    const tags = run.tags.filter((tag) => tag.startsWith("@core-"));
    if (
      tags.length !== 1 ||
      !Object.values(CORE_WORKFLOW).some((tag) => tags.includes(tag))
    ) {
      failures.push(
        `Expected one registered workflow for "${run.title ?? "an unnamed test"}", received ${tags.join(", ") || "none"}`,
      );
    }
  }
  return failures;
};

export const workflowFailures = (runs: readonly WorkflowRun[]) => [
  ...workflowVerdicts(runs).flatMap(({ failures }) => failures),
  ...unregisteredWorkflows(runs),
];
