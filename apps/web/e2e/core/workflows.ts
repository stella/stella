/** One stable id per user-visible outcome, independent of Playwright titles. */
export const CORE_WORKFLOW = {
  close: "@core-docx-close",
  aiEdit: "@core-docx-ai-edit",
  allMarkup: "@core-docx-all-markup",
  simpleMarkup: "@core-docx-simple-markup",
  noMarkup: "@core-docx-no-markup",
  originalMarkup: "@core-docx-original-markup",
  fullscreen: "@core-docx-fullscreen",
  handoff: "@core-docx-handoff",
  switchFile: "@core-docx-switch",
  resume: "@core-docx-resume",
  checkpoints: "@core-docx-checkpoints",
  unchanged: "@core-docx-unchanged",
  upload: "@core-file-drop",
  rename: "@core-file-rename",
  visibility: "@core-matter-visibility",
  template: "@core-template-authoring",
  chat: "@core-chat-rename",
  newThread: "@core-chat-new-thread",
  taskName: "@core-task-name-on-close",
} as const;

type WorkflowRun = {
  tags: readonly string[];
  expectedStatus: string;
  results: readonly { status: string }[];
};

export const workflowFailures = (runs: readonly WorkflowRun[]) => {
  const failures: string[] = [];
  for (const tag of Object.values(CORE_WORKFLOW)) {
    const matches = runs.filter((run) => run.tags.includes(tag));
    const run = matches.at(0);
    if (!run || matches.length !== 1) {
      failures.push(`${tag} matched ${matches.length} tests, expected one`);
    } else if (
      run.expectedStatus !== "passed" ||
      run.results.length !== 1 ||
      run.results.at(0)?.status !== "passed"
    ) {
      failures.push(`${tag} must pass on its first and only attempt`);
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
