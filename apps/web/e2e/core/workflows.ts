import { pushEach } from "@stll/collections";

import {
  EVIDENCE_ANNOTATION,
  MOCK_ANNOTATION,
  type WorkflowSequence,
} from "./evidence";

/** One stable id per user-visible outcome, independent of Playwright titles. */
export const CORE_WORKFLOW = {
  close: "@core-docx-close",
  aiEdit: "@core-docx-ai-edit",
  aiAccept: "@core-docx-ai-accept",
  aiAcceptReplay: "@core-docx-ai-accept-replay",
  aiAcceptUnsaved: "@core-docx-ai-accept-unsaved",
  aiReview: "@core-docx-ai-review",
  allMarkup: "@core-docx-all-markup",
  simpleMarkup: "@core-docx-simple-markup",
  noMarkup: "@core-docx-no-markup",
  originalMarkup: "@core-docx-original-markup",
  fullscreen: "@core-docx-fullscreen",
  handoff: "@core-docx-handoff",
  switchFile: "@core-docx-switch",
  pageExit: "@core-docx-page-exit",
  resume: "@core-docx-resume",
  checkpoints: "@core-docx-checkpoints",
  lostAutosave: "@core-docx-autosave-replay",
  lostFinish: "@core-docx-finish-replay",
  unchanged: "@core-docx-unchanged",
  restore: "@core-docx-restore",
  upload: "@core-file-drop",
  rename: "@core-file-rename",
  visibility: "@core-matter-visibility",
  template: "@core-template-authoring",
  templateAiEdit: "@core-template-ai-edit",
  teamSkill: "@core-team-skill",
  chat: "@core-chat-rename",
  newThread: "@core-chat-new-thread",
  taskName: "@core-task-name-on-close",
  organizationLogin: "@core-organization-login",
  professionalUse: "@core-professional-use",
  overviewTask: "@core-overview-create",
  listItem: "@core-list-item",
  searchTask: "@core-search-task",
  sendAfterStop: "@core-chat-send-after-stop",
} as const;

type WorkflowTag = (typeof CORE_WORKFLOW)[keyof typeof CORE_WORKFLOW];

const published = ["finalize", "versions", "download", "navigation"] as const;
const savedTemplate = [
  "save-template",
  "template",
  "download",
  "navigation",
] as const;
const display = [...published, "versions"] as const;
const acceptedDecision = [
  "send",
  "propose",
  "pending-suggestions",
  "resolve-proposal",
  "finalize",
  "versions",
  "navigation",
  "pending-suggestions",
  "versions",
  "entity",
  "download",
] as const;
const approved = ["send", "entity", "download", "versions"] as const;
const task = ["update-task", "task", "navigation"] as const;

// Ordered subsequences: setup reads cannot satisfy a post-write requirement.
// Poll retries and unrelated requests need not be counted.
export const REQUIRED_EVIDENCE = {
  [CORE_WORKFLOW.close]: published,
  [CORE_WORKFLOW.fullscreen]: published,
  [CORE_WORKFLOW.handoff]: published,
  [CORE_WORKFLOW.switchFile]: [...published, "download"],
  // Chromium can finish a keepalive after the page stops observing responses.
  [CORE_WORKFLOW.pageExit]: [
    "checkpoint",
    "entity",
    "versions",
    "download",
    "navigation",
    "versions",
  ],
  [CORE_WORKFLOW.resume]: [
    "checkpoint",
    "versions",
    "navigation",
    "versions",
    ...published,
    "versions",
  ],
  [CORE_WORKFLOW.checkpoints]: [
    "checkpoint",
    "versions",
    "checkpoint",
    "versions",
    ...published,
    "versions",
  ],
  [CORE_WORKFLOW.lostAutosave]: [
    "checkpoint",
    "versions",
    ...published,
    "versions",
  ],
  [CORE_WORKFLOW.lostFinish]: [...published, "versions"],
  [CORE_WORKFLOW.unchanged]: ["finalize", "versions", "entity", "download"],
  [CORE_WORKFLOW.aiAccept]: acceptedDecision,
  [CORE_WORKFLOW.aiAcceptReplay]: acceptedDecision,
  [CORE_WORKFLOW.aiAcceptUnsaved]: [
    "send",
    "propose",
    "pending-suggestions",
    "resolve-proposal",
    "navigation",
    "pending-suggestions",
    "versions",
    "entity",
    "download",
  ],
  [CORE_WORKFLOW.aiReview]: [
    "send",
    "propose",
    "pending-suggestions",
    "resolve-proposal",
    "navigation",
    "pending-suggestions",
    "rejected-suggestions",
    "versions",
    "download",
  ],
  [CORE_WORKFLOW.aiEdit]: [
    ...approved,
    ...approved,
    "navigation",
    "entity",
    "versions",
  ],
  [CORE_WORKFLOW.allMarkup]: display,
  [CORE_WORKFLOW.simpleMarkup]: display,
  [CORE_WORKFLOW.noMarkup]: display,
  [CORE_WORKFLOW.originalMarkup]: display,
  [CORE_WORKFLOW.restore]: [
    "restore",
    "navigation",
    "versions",
    "entity",
    "download",
    "download",
    "download",
  ],
  [CORE_WORKFLOW.upload]: [
    "upload",
    "tree",
    "entity",
    "download",
    "navigation",
  ],
  [CORE_WORKFLOW.rename]: ["rename-file", "navigation", "entity"],
  [CORE_WORKFLOW.visibility]: [
    "update-matter",
    "matter",
    "update-matter",
    "matter",
    "update-matter",
    "matter",
    "navigation",
  ],
  [CORE_WORKFLOW.template]: savedTemplate,
  [CORE_WORKFLOW.templateAiEdit]: ["send", ...savedTemplate],
  [CORE_WORKFLOW.teamSkill]: [
    "update-skill",
    "update-skill",
    "update-skill",
    "skill",
    "navigation",
    "send",
    "skill-access",
    "skill",
  ],
  [CORE_WORKFLOW.chat]: ["rename-chat", "title"],
  [CORE_WORKFLOW.newThread]: [
    "send",
    "send-second-thread",
    "second-thread-messages",
    "messages",
    "navigation",
  ],
  [CORE_WORKFLOW.sendAfterStop]: [
    "send",
    "send",
    "send",
    "messages",
    "navigation",
    "messages",
  ],
  [CORE_WORKFLOW.taskName]: task,
  [CORE_WORKFLOW.searchTask]: ["create-task", ...task, "tasks"],
  [CORE_WORKFLOW.overviewTask]: ["create-task", "navigation", "tasks"],
  [CORE_WORKFLOW.listItem]: [
    "create-list",
    "create-task",
    "navigation",
    "lists",
    "list-items",
  ],
  [CORE_WORKFLOW.organizationLogin]: ["activate", "navigation", "session"],
  [CORE_WORKFLOW.professionalUse]: ["accept", "acceptance", "matter-list"],
} as const satisfies Record<WorkflowTag, WorkflowSequence>;

type WorkflowAnnotation = { type: string; description?: string | undefined };

const evidenceFailures = (
  tag: WorkflowTag,
  annotations: readonly WorkflowAnnotation[],
) => {
  const required = REQUIRED_EVIDENCE[tag];
  let next = 0;
  for (const { type, description } of annotations) {
    if (type === MOCK_ANNOTATION) {
      return [`${tag} supplied a mocked response`];
    }
    if (
      type === EVIDENCE_ANNOTATION &&
      description !== undefined &&
      description === required.at(next)
    ) {
      next += 1;
    }
  }
  const missing = required.slice(next);
  return missing.length === 0
    ? []
    : [`${tag} missing ordered evidence: ${missing.join(", ")}`];
};

type WorkflowRun = {
  tags: readonly string[];
  expectedStatus: string;
  results: readonly {
    status: string;
    annotations: readonly WorkflowAnnotation[];
  }[];
};

export const workflowFailures = (runs: readonly WorkflowRun[]) => {
  const failures: string[] = [];
  for (const tag of Object.values(CORE_WORKFLOW)) {
    const matches = runs.filter((run) => run.tags.includes(tag));
    const run = matches.at(0);
    const result = run?.results.at(0);
    if (!run || matches.length !== 1) {
      failures.push(`${tag} matched ${matches.length} tests, expected one`);
    } else if (
      run.expectedStatus !== "passed" ||
      run.results.length !== 1 ||
      result?.status !== "passed"
    ) {
      failures.push(`${tag} must pass on its first and only attempt`);
    } else {
      pushEach(failures, evidenceFailures(tag, result.annotations));
    }
  }
  for (const run of runs) {
    const tags = run.tags.filter((tag) => tag.startsWith("@core-"));
    if (
      tags.length !== 1 ||
      !Object.values(CORE_WORKFLOW).some((tag) => tags.includes(tag))
    ) {
      failures.push(
        `Expected one registered workflow per test, received ${tags.join(", ")}`,
      );
    }
  }
  return failures;
};
