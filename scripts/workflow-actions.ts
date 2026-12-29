/**
 * Where a job checks out the shared actions from the workflow's own commit. A
 * pinned run tests another commit, and `$/` would download the whole
 * repository before the first step. Inside `.git`, no formatter, file list or
 * image build of the tested commit reads the folder, whatever that commit
 * ignores. This module imports nothing, so guards that run before an install
 * can load it.
 */
export const WORKFLOW_ACTIONS_PATH = ".git/workflow-actions";

/** The folders CI fills from the workflow's own commit. */
export const WORKFLOW_REVISION_PATHS: readonly unknown[] = [
  WORKFLOW_ACTIONS_PATH,
  ".workflow-tooling",
];

/** How a step names an action of that checkout: `./` is the workspace root. */
export const WORKFLOW_ACTIONS_PREFIX = `./${WORKFLOW_ACTIONS_PATH}/`;

/** Actions that always run from the workflow's own commit. */
export const WORKFLOW_REVISION_ACTIONS = [
  "ci-install",
  "ci-store-save",
  "mobile-bundle-start",
] as const;

const workflowAction = (name: (typeof WORKFLOW_REVISION_ACTIONS)[number]) =>
  `${WORKFLOW_ACTIONS_PREFIX}.github/actions/${name}`;

export const CI_INSTALL_ACTION = workflowAction("ci-install");
export const CI_STORE_SAVE_ACTION = workflowAction("ci-store-save");

export const SETUP_BUN_CACHED = "stella/.github/actions/setup-bun-cached@";

/** Both actions install the Bun version that `bun-version-file` names. */
export const isBunSetup = (uses: unknown): uses is string =>
  typeof uses === "string" &&
  (uses.startsWith("oven-sh/setup-bun@") || uses.startsWith(SETUP_BUN_CACHED));

/** The repository path of an action from that checkout; other paths stay. */
export const repositoryActionPath = (uses: string) =>
  uses.startsWith(WORKFLOW_ACTIONS_PREFIX)
    ? `./${uses.slice(WORKFLOW_ACTIONS_PREFIX.length)}`
    : uses;
