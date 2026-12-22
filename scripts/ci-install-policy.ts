import { installWarningBudgetMs } from "./ci-install";
import { lexShell } from "./install-free-ci";
import { flattenWorkflowSteps } from "./workflow-steps";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

type InstallWorkflowPolicy =
  | { type: "check"; scope: "windows" | "all" }
  | { type: "pinned-release"; reason: string };

const CI_INSTALL_ACTION_SELECTORS = new Set([
  "$/.github/actions/ci-install",
  "./.github/actions/ci-install",
]);

const isCiInstallAction = (step: Record<string, unknown>) =>
  typeof step["uses"] === "string" &&
  CI_INSTALL_ACTION_SELECTORS.has(step["uses"]);

const isMisownedCiInstallAction = (step: Record<string, unknown>) =>
  typeof step["uses"] === "string" &&
  /(?:^|\/)\.github\/actions\/ci-install(?:@[^/]+)?$/u.test(step["uses"]) &&
  !CI_INSTALL_ACTION_SELECTORS.has(step["uses"]);

const stepRunsOnWindows = (
  step: Record<string, unknown>,
  jobIncludesWindows: boolean,
) => {
  const condition = step["if"];
  if (typeof condition !== "string") {
    return jobIncludesWindows;
  }
  if (/matrix\.os\s*==\s*['"]macos['"]/u.test(condition)) {
    return false;
  }
  if (/matrix\.os\s*==\s*['"]windows['"]/u.test(condition)) {
    return true;
  }
  return jobIncludesWindows;
};

const compositeInstallFlags = (step: Record<string, unknown>) => {
  const inputs = isRecord(step["with"]) ? step["with"] : null;
  const serialized = inputs?.["flags"];
  if (typeof serialized !== "string") {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(serialized);
    if (
      !Array.isArray(parsed) ||
      !parsed.every((flag) => typeof flag === "string" && flag.trim() !== "")
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
};

type ScopedActionValidation = {
  name: string;
  job: Record<string, unknown>;
  step: Record<string, unknown>;
  windowsInstall: boolean;
};

type InstallDeadlineValidation = Pick<
  ScopedActionValidation,
  "name" | "job" | "step"
>;

const installDeadlineProblems = ({
  name,
  job,
  step,
}: InstallDeadlineValidation) => {
  const problems: string[] = [];
  if (step["timeout-minutes"] !== undefined) {
    problems.push(
      `${name}: install must use the job timeout as its only deadline`,
    );
  }
  const limit = job["timeout-minutes"];
  if (typeof limit !== "number" || !Number.isFinite(limit) || limit <= 0) {
    problems.push(`${name}: install needs a bounded job timeout`);
  }
  return problems;
};

const scopedActionProblems = ({
  name,
  job,
  step,
  windowsInstall,
}: ScopedActionValidation) => {
  const problems: string[] = [];
  const flags = compositeInstallFlags(step);
  if (
    flags === null ||
    !flags.includes("--frozen-lockfile") ||
    !flags.includes("--ignore-scripts")
  ) {
    problems.push(
      `${name}: ci-install action needs ordered frozen install flags`,
    );
  }
  const inputs = isRecord(step["with"]) ? step["with"] : {};
  const logFile = inputs["log-file"];
  if (
    logFile !== undefined &&
    (typeof logFile !== "string" ||
      (logFile !== "" && !logFile.includes("/bun-install/")))
  ) {
    problems.push(`${name}: ci-install action needs a retained failure log`);
  }
  for (const item of installDeadlineProblems({ name, job, step })) {
    problems.push(item);
  }
  const requested = inputs["installer-budget-ms"];
  if (requested !== undefined && typeof requested !== "string") {
    problems.push(
      `${name}: installer budget must be a literal millisecond string`,
    );
    return problems;
  }
  try {
    installWarningBudgetMs(windowsInstall ? "win32" : "linux", requested);
  } catch {
    problems.push(`${name}: invalid installer budget`);
    return problems;
  }
  return problems;
};

const WORKFLOW_EXCLUSIONS = {
  "release-desktop.yml": {
    type: "pinned-release",
    reason:
      "Checks out a pinned release SHA; repository install scripts may not exist there.",
  },
} as const satisfies Record<
  string,
  Extract<InstallWorkflowPolicy, { type: "pinned-release" }>
>;

export const installWorkflowPolicy = (file: string): InstallWorkflowPolicy => {
  const exclusion = Object.entries(WORKFLOW_EXCLUSIONS).find(
    ([name]) => name === file,
  );
  return (
    exclusion?.[1] ?? {
      type: "check",
      scope: file === "ci.yml" ? "all" : "windows",
    }
  );
};

/** Windows workflows and CI installs share progress monitoring and retained logs. */
export const boundedInstallProblems = (
  workflow: unknown,
  scope: "windows" | "all",
) => {
  if (!isRecord(workflow) || !isRecord(workflow["jobs"])) {
    return ["Expected workflow jobs"];
  }
  const problems: string[] = [];
  for (const [name, job] of Object.entries(workflow["jobs"])) {
    if (!isRecord(job) || !Array.isArray(job["steps"])) {
      continue;
    }
    const windows = JSON.stringify([
      job["runs-on"],
      isRecord(job["strategy"]) ? job["strategy"]["matrix"] : null,
    ]).includes("windows");
    if (scope === "windows" && !windows) {
      continue;
    }
    const steps = flattenWorkflowSteps(job["steps"]);
    const uploads = steps.filter(
      (step) =>
        typeof step["uses"] === "string" &&
        step["uses"].startsWith("actions/upload-artifact@") &&
        step["if"] === "failure()" &&
        isRecord(step["with"]) &&
        step["with"]["path"] === `\${{ runner.temp }}/bun-install/*.log`,
    );
    for (const [index, step] of steps.entries()) {
      const windowsInstall = stepRunsOnWindows(step, windows);
      if (isMisownedCiInstallAction(step)) {
        problems.push(`${name}: install bypasses scripts/ci-install.ts`);
        continue;
      }
      if (isCiInstallAction(step)) {
        for (const item of scopedActionProblems({
          name,
          job,
          step,
          windowsInstall,
        })) {
          problems.push(item);
        }
        continue;
      }
      if (typeof step["run"] !== "string") {
        continue;
      }
      for (const event of lexShell(step["run"])) {
        if (event.type !== "command" || event.words.at(0) !== "bun") {
          continue;
        }
        const program = event.words.at(1);
        const owner = program?.endsWith("/ci-install.ts") === true;
        const install = event.words.some((word) =>
          ["install", "i", "ci", "add"].includes(word),
        );
        if (!owner && install) {
          problems.push(`${name}: install bypasses scripts/ci-install.ts`);
        }
        if (!owner) {
          continue;
        }
        for (const item of installDeadlineProblems({ name, job, step })) {
          problems.push(item);
        }
        if (
          !uploads.some((upload) => steps.indexOf(upload) > index) ||
          !event.words.some((word) => word.includes("/bun-install/"))
        ) {
          problems.push(`${name}: install needs a retained failure log`);
        }
      }
    }
  }
  return problems;
};

/** Audit every scoped composite caller, including non-Windows auxiliary jobs. */
export const compositeInstallProblems = (workflow: unknown) => {
  if (!isRecord(workflow) || !isRecord(workflow["jobs"])) {
    return boundedInstallProblems(workflow, "all");
  }
  const jobs = new Map<string, unknown>();
  const directProblems: string[] = [];
  for (const [name, job] of Object.entries(workflow["jobs"])) {
    if (!isRecord(job) || !Array.isArray(job["steps"])) {
      jobs.set(name, job);
      continue;
    }
    const flattened = flattenWorkflowSteps(job["steps"]);
    for (const step of flattened) {
      if (typeof step["run"] !== "string") {
        continue;
      }
      if (
        lexShell(step["run"]).some(
          (event) =>
            event.type === "command" &&
            event.words.at(0) === "bun" &&
            event.words.at(1)?.endsWith("/ci-install.ts") === true,
        )
      ) {
        for (const item of installDeadlineProblems({ name, job, step })) {
          directProblems.push(item);
        }
      }
    }
    const steps = flattened.filter(
      (step) => isCiInstallAction(step) || isMisownedCiInstallAction(step),
    );
    jobs.set(name, { ...job, steps });
  }
  return [
    ...directProblems,
    ...boundedInstallProblems({ jobs: Object.fromEntries(jobs) }, "all"),
  ];
};
