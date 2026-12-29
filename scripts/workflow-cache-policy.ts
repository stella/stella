// This classification owns both cache prohibition and raw Bun setup eligibility.
// Cold-scanner wiring and explicit no-cache runtime inputs are contracts; where
// a no-cache input or a raw Bun setup is allowed outside the structural rules,
// the job is listed below with the reason.
import { definitelyFalse } from "./github-expression";
import { stellaSharedBumpSteps, stellaSharedShift } from "./stella-shared-ref";
import {
  CI_INSTALL_ACTION,
  CI_STORE_SAVE_ACTION,
  isBunSetup,
  SETUP_BUN_CACHED,
} from "./workflow-actions";
import { flattenWorkflowSteps } from "./workflow-steps";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const triggers = (on: unknown): string[] => {
  if (typeof on === "string") {
    return [on];
  }
  if (Array.isArray(on)) {
    return on.filter((event): event is string => typeof event === "string");
  }
  return isRecord(on) ? Object.keys(on) : [];
};

// Release and deploy jobs restore caches from the default branch's scope.
// pull_request runs save only to their own pull request's scope, but
// workflow_run runs save to the default branch's scope: a fork pull request
// can trigger them, and they run release and signing jobs. So none of their
// jobs may save to or restore from any cache, and a reusable workflow they
// call must be one reviewed for that.
const DEFAULT_SCOPE_EVENTS = ["workflow_run"];
const REVIEWED_REUSABLE_WORKFLOWS: Record<string, string> = {
  "./.github/workflows/desktop-starts.yml":
    "Pinned checkout and signed installer checks only. workflow-run-trust.test.ts applies the caller's cache restrictions to these jobs.",
  "stella/.github/.github/workflows/npm-independent-release.yml@a43312a4b9e72a1461684d256f0e98eb5c322a22":
    "checkout, artifact download, setup-node without a cache input, hardened publish action from the pinned release-tooling checkout; no cache",
};
const DESKTOP_WINDOWS_BUILD_CACHE_USE =
  "baptiste0928/cargo-install caches installed Rust binaries";
const REVIEWED_LOCAL_ACTIONS: Record<string, string> = {
  "./.github/actions/provenance":
    "subject validation and pinned attestation actions only; no cache",
  "./.github/actions/desktop-windows-build": DESKTOP_WINDOWS_BUILD_CACHE_USE,
  "./.github/actions/setup-rust":
    "installs the pinned toolchain with the runner's rustup; no cache",
  "./.github/actions/setup-vulkan-sdk":
    "uses the Vulkan SDK cache only when its cache input is `use`; release builds pass `none` and install the checksum-pinned SDK afresh",
  [CI_INSTALL_ACTION]:
    "exact scoped store restore; save only after a successful frozen install on main",
  // release-desktop restores the same action from the workflow revision
  // because the pinned release checkout replaces the workspace.
  "./.release-tooling/desktop-windows-build": DESKTOP_WINDOWS_BUILD_CACHE_USE,
};

export const MAIN_ONLY_BUN_CACHE_SAVE = `\${{ github.ref == 'refs/heads/main' }}`;

// oven-sh/setup-bun caches only the Bun executable; it has no package cache.
// Its `no-cache: true` therefore skips no package store: it makes every run
// download Bun from GitHub releases, so a releases outage fails the job.
// Default-scope and publish-chain jobs may set it by structure. Other jobs
// may set it only when they must restore no cache at all, listed here with
// why. Keys are `<repo-relative file>#<job id>`; a composite action's job id
// is `composite`.
const CACHE_FREE_BUN_JOBS: Record<string, string> = {
  ".github/actions/build-web-image/action.yml#composite":
    "builds the web image that release and deploy jobs publish",
  ".github/workflows/generated-conflicts-publish.yml#publish":
    "holds the generated-conflicts push key",
  ".github/workflows/main-heavy.yml#validate":
    "runs the release queue history check from the trusted release-proof checkout",
  ".github/workflows/main-pr-depth.yml#validate":
    "runs the release queue history check from the trusted release-proof checkout",
  ".github/workflows/mobile-release-plan.yml#plan":
    "plans which mobile builds a release ships",
  ".github/workflows/network-baseline-deliver.yml#deliver":
    "validates and publishes the immutable main network recording",
  ".github/workflows/refresh-rust.yml#refresh":
    "compiles newly resolved dependencies without sharing a cache",
  ".github/workflows/refresh-upstream-pins.yml#regenerate":
    "runs freshly refreshed upstream code, so it saves no cache that later jobs restore",
  ".github/workflows/release-mobile-ios.yml#testflight":
    "builds the iOS app shipped to TestFlight",
  ".github/workflows/release-proof.yml#dispatch":
    "runs main's release candidate verifier and dispatches the release tag with an actions: write token",
  ".github/workflows/release-rehearsal.yml#rehearse":
    "rehearses the release from the release revision",
};

// Ordinary jobs set Bun up through the shared install owner unless listed
// here with why they need no shared package store.
const UNSTORED_BUN_JOBS: Record<string, string> = {
  ".github/workflows/autofix.yml#regenerate-scope": "installs nothing",
  ".github/workflows/ci.yml#dependency-review":
    "parses workflow YAML and installs nothing",
  ".github/workflows/ci.yml#postgres-service-suites":
    "its filtered API/CLI install (8-13 s in run 38089283216) is cheaper than a store restore",
  ".github/workflows/fetch-public-documents.yml#fetch": "installs nothing",
  ".github/workflows/journey-canary.yml#journeys": "installs nothing",
  ".github/workflows/merge-group-hold.yml#dequeue-held-pull-request":
    "runs one dependency-free script from the default branch; installs nothing",
  ".github/workflows/merge-group-hold.yml#merge-group-hold":
    "runs one dependency-free script from the target branch; installs nothing",
  ".github/workflows/pr-lint.yml#pr-body-log-lines":
    "checks the pull request body with one dependency-free script; installs nothing",
  ".github/workflows/refresh-upstream-pins.yml#publish":
    "rewrites pins with one dependency-free script; installs nothing",
  ".github/workflows/refresh-upstream-pins.yml#resolve":
    "resolves pins with one dependency-free script; installs nothing",
};

const setsBunNoCache = (step: unknown) =>
  isRecord(step) &&
  typeof step["uses"] === "string" &&
  step["uses"].startsWith("oven-sh/setup-bun@") &&
  isRecord(step["with"]) &&
  step["with"]["no-cache"] === true;

/** Why a step can save to the Actions cache, or null when it cannot. */
const cacheSave = (step: Record<string, unknown>): string | null => {
  const uses = typeof step["uses"] === "string" ? step["uses"] : "";
  const inputs = isRecord(step["with"]) ? step["with"] : {};
  if (uses === "") {
    return null;
  }
  if (uses.startsWith("./")) {
    return uses in REVIEWED_LOCAL_ACTIONS
      ? null
      : `local action ${uses} is not reviewed for cache use`;
  }
  if (/^actions\/cache(\/save)?@/u.test(uses)) {
    return `${uses} saves a cache`;
  }
  if (/setup-bun-cached@|^Swatinem\/rust-cache@/u.test(uses)) {
    return `${uses} saves a cache`;
  }
  if (uses.startsWith("oven-sh/setup-bun@") && inputs["no-cache"] !== true) {
    return `${uses} caches the Bun binary unless no-cache is true`;
  }
  const setupGo = uses.startsWith("actions/setup-go@");
  if (setupGo && inputs["cache"] !== false) {
    return `${uses} caches by default unless cache is false`;
  }
  if (
    /^actions\/setup-[a-z]+@/u.test(uses) &&
    !setupGo &&
    inputs["cache"] !== undefined &&
    inputs["cache"] !== false &&
    inputs["cache"] !== ""
  ) {
    return `${uses} saves a cache through its cache input`;
  }
  if (
    typeof inputs["cache-to"] === "string" &&
    inputs["cache-to"].includes("type=gha")
  ) {
    return `${uses} exports its layers to the Actions cache`;
  }
  return null;
};

// The repository's caches share one quota, and only runs on the same ref read a
// cache that a pull request or merge group saved. So every ref restores and
// main alone saves, unless the save is listed here with why it may run
// elsewhere. Keys are `<repo-relative file>#<job id>#<step name>`.
const UNGUARDED_CACHE_SAVES: Record<string, string> = {
  ".github/actions/desktop-windows-build/action.yml#composite#Install trusted-signing-cli":
    "runs only in signed release builds; dry runs on other refs skip it",
  ".github/workflows/ci.yml#generated-sources#Save generated sources":
    "a few megabytes keyed on the exact commit, read back only by a re-run of the same ref",
  ".github/workflows/manual-checks.yml#install-cache-linux#Register isolated cache save measurement":
    "a manually dispatched benchmark that measures the save itself",
};

const ON_MAIN = { values: { "github.ref": "refs/heads/main" } };

// All that holds on every other ref is that this comparison is false, so any
// other test of the ref stays unknown and cannot prove a condition main-only.
const onOtherRefs = (expression: string) =>
  expression.replaceAll(
    /(?<![\w.-])github\.ref\s*==\s*'refs\/heads\/main'/gu,
    "false",
  );

/** Whether a step or job condition can hold on main and on no other ref. */
const runsOnlyOnMain = (condition: unknown) =>
  typeof condition === "string" &&
  condition.trim() !== "" &&
  !definitelyFalse(condition, ON_MAIN) &&
  definitelyFalse(onOtherRefs(condition), { values: {} });

const GHA_BUILDKIT_CACHE_EXPORT_PROBLEM =
  "BuildKit cache-to type=gha is forbidden; exporting image layers to the Actions cache stalls builds and exhausts the shared cache quota (use type=registry or omit cache-to)";

const isGhaCacheExporter = (value: string): boolean =>
  value
    .split(/[\r\n,'"]+/u)
    .some((part) => part.replaceAll(/\s+/gu, "").toLowerCase() === "type=gha");

/** Whether a step exports Docker/BuildKit layers to the GitHub Actions cache. */
const hasGhaBuildkitCacheExport = (step: Record<string, unknown>): boolean => {
  const inputs = isRecord(step["with"]) ? step["with"] : {};
  const cacheTo = inputs["cache-to"];
  if (typeof cacheTo === "string" && isGhaCacheExporter(cacheTo)) {
    return true;
  }
  const run = step["run"];
  if (typeof run !== "string") {
    return false;
  }
  const tokens = run.split(/\s+/u);
  return tokens.some((token, index) => {
    if (token === "--cache-to") {
      const next = tokens.at(index + 1);
      return next !== undefined && isGhaCacheExporter(next);
    }
    return (
      token.startsWith("--cache-to=") &&
      isGhaCacheExporter(token.slice("--cache-to=".length))
    );
  });
};

/** Why a step of an ordinary job can write the Actions cache on any ref. */
export const cacheSaveReason = (
  step: Record<string, unknown>,
): string | null => {
  const uses = typeof step["uses"] === "string" ? step["uses"] : "";
  if (uses === CI_STORE_SAVE_ACTION) {
    return `${uses} saves a cache`;
  }
  // Other local actions are reviewed as composite actions of their own.
  // Both Bun setups have their own checks.
  if (
    /^[$.]\/|^oven-sh\/setup-bun@|^stella\/\.github\/actions\/setup-bun-cached@/u.test(
      uses,
    )
  ) {
    return null;
  }
  if (uses.startsWith("baptiste0928/cargo-install@")) {
    return `${uses} saves the binaries it installs`;
  }
  return cacheSave(step);
};

type CacheSaveReview = { problems: string[]; exemptions: string[] };

type ReviewCacheSaveOptions = {
  name: string;
  job: Record<string, unknown>;
  step: Record<string, unknown>;
  file: string | undefined;
};

const reviewCacheSave = ({
  name,
  job,
  step,
  file,
}: ReviewCacheSaveOptions): CacheSaveReview => {
  const reason = cacheSaveReason(step);
  if (reason === null) {
    return { problems: [], exemptions: [] };
  }
  if (
    typeof step["uses"] === "string" &&
    step["uses"].startsWith("actions/cache@")
  ) {
    return {
      problems: [
        `job '${name}': ${reason} on every ref; split it into actions/cache/restore and an actions/cache/save step whose if requires github.ref == 'refs/heads/main'`,
      ],
      exemptions: [],
    };
  }
  if (runsOnlyOnMain(step["if"]) || runsOnlyOnMain(job["if"])) {
    return { problems: [], exemptions: [] };
  }
  // Only a named step of a known file can be listed.
  if (file !== undefined && typeof step["name"] === "string") {
    const key = `${file}#${name}#${step["name"]}`;
    if (key in UNGUARDED_CACHE_SAVES) {
      return { problems: [], exemptions: [key] };
    }
  }
  return {
    problems: [
      `job '${name}': ${reason}, which must be main-only; require github.ref == 'refs/heads/main' in the step's if (or make cache-to empty elsewhere), or list the step in UNGUARDED_CACHE_SAVES (scripts/workflow-cache-policy.ts) with why it may run on other refs`,
    ],
    exemptions: [],
  };
};

/** Whether a job has a runner that is not Linux. */
const runsOffLinux = (job: Record<string, unknown>) => {
  const runner = job["runs-on"];
  const strategy = isRecord(job["strategy"]) ? job["strategy"] : {};
  return /\b(?:windows|macos|xcode)-/u.test(
    JSON.stringify([
      runner,
      typeof runner === "string" && runner.includes("matrix.")
        ? strategy["matrix"]
        : null,
    ]),
  );
};

/**
 * On Linux some main run always reads the shared Bun executable. The few
 * Windows and macOS jobs let main's copy expire, and setup-bun then saves one
 * copy per ref; `warm` saves on main alone.
 */
const savesBunPerRef = (
  job: Record<string, unknown>,
  step: Record<string, unknown>,
) =>
  isBunSetup(step["uses"]) &&
  runsOffLinux(job) &&
  !(
    step["uses"].startsWith(SETUP_BUN_CACHED) &&
    isRecord(step["with"]) &&
    step["with"]["executable-cache"] === "warm"
  );

type JobCachePolicyOptions = {
  workflow: unknown;
  job: Record<string, unknown>;
};
export const usesDefaultCacheScope = (workflow: unknown) =>
  isRecord(workflow) &&
  triggers(workflow["on"]).some((event) =>
    DEFAULT_SCOPE_EVENTS.includes(event),
  );

const hasPublishToken = (workflow: unknown, job: unknown) => {
  if (!isRecord(job)) {
    return false;
  }
  const permissions =
    job["permissions"] ??
    (isRecord(workflow) ? workflow["permissions"] : undefined);
  if (typeof permissions === "string") {
    return permissions !== "read-all";
  }
  return (
    isRecord(permissions) &&
    ["id-token", "contents", "packages"].some(
      (key) =>
        permissions[key] === "write" ||
        (typeof permissions[key] === "string" &&
          permissions[key].includes("${{")),
    )
  );
};

const hasArtifactStep = (job: unknown, operation: string) =>
  isRecord(job) &&
  Array.isArray(job["steps"]) &&
  flattenWorkflowSteps(job["steps"]).some(
    (step: unknown) =>
      isRecord(step) &&
      typeof step["uses"] === "string" &&
      step["uses"].startsWith(`actions/${operation}-artifact@`),
  );

// Protect the full dependency chain of a publishing token. Artifact readers
// can consume uploads without a needs edge, so include those producers too.
const publishingJobNames = (workflow: unknown) => {
  if (!isRecord(workflow) || !isRecord(workflow["jobs"])) {
    return new Set<string>();
  }
  const jobs = workflow["jobs"];
  const protectedJobs = new Set(
    Object.keys(jobs).filter((name) => hasPublishToken(workflow, jobs[name])),
  );
  const pending = [...protectedJobs];
  while (pending.length > 0) {
    const name = pending.pop();
    if (name === undefined) {
      continue;
    }
    const job = jobs[name];
    if (!isRecord(job)) {
      continue;
    }
    const needs = job["needs"];
    const dependencies = Array.isArray(needs)
      ? needs.filter(
          (dependency): dependency is string => typeof dependency === "string",
        )
      : [];
    if (typeof needs === "string") {
      dependencies.push(needs);
    }
    if (hasArtifactStep(job, "download")) {
      for (const item of Object.keys(jobs).filter((candidate) =>
        hasArtifactStep(jobs[candidate], "upload"),
      )) {
        dependencies.push(item);
      }
    }
    if (hasArtifactStep(job, "upload")) {
      for (const item of Object.keys(jobs).filter((candidate) =>
        hasArtifactStep(jobs[candidate], "download"),
      )) {
        dependencies.push(item);
      }
    }
    for (const dependency of dependencies) {
      if (protectedJobs.has(dependency)) {
        continue;
      }
      if (!isRecord(jobs[dependency])) {
        continue;
      }
      protectedJobs.add(dependency);
      pending.push(dependency);
    }
  }
  return protectedJobs;
};

export const jobCachePolicy = ({ workflow, job }: JobCachePolicyOptions) => {
  if (usesDefaultCacheScope(workflow)) {
    return "default-scope";
  }
  const steps = flattenWorkflowSteps(job["steps"] ?? []);
  if (
    steps.some(
      (step: unknown) =>
        isRecord(step) && step["uses"] === "./.github/actions/safe-chain",
    )
  ) {
    return "cold-install";
  }
  if (
    steps.some(
      (step: unknown) =>
        isRecord(step) &&
        typeof step["uses"] === "string" &&
        /(?:oven-sh\/setup-bun|stella\/\.github\/actions\/setup-bun-cached)@/u.test(
          step["uses"],
        ) &&
        isRecord(step["with"]) &&
        step["with"]["no-cache"] === true,
    )
  ) {
    return "no-cache";
  }
  if (inPublishChain(workflow, job)) {
    return "publish-chain";
  }
  return "install-cache";
};

const inPublishChain = (workflow: unknown, job: Record<string, unknown>) =>
  hasPublishToken(workflow, job) ||
  (isRecord(workflow) &&
    isRecord(workflow["jobs"]) &&
    Object.entries(workflow["jobs"]).some(
      ([name, candidate]) =>
        candidate === job && publishingJobNames(workflow).has(name),
    ));

// These mobile jobs have no main-branch writer for a mobile-only store.
// Fingerprinting installs both revisions on Linux and just the head on macOS.
const MOBILE_INSTALL_COUNTS = new Map([
  [".github/workflows/mobile-fingerprint-check.yml#fingerprint", 2],
  [".github/workflows/mobile-fingerprint-check.yml#fingerprint-macos", 1],
  [".github/workflows/mobile-fingerprint-check.yml#release-build", 1],
  [".github/workflows/mobile-share-journey.yml#share", 1],
]);
const MOBILE_INSTALL =
  "bash scripts/retry.sh bun install --frozen-lockfile --ignore-scripts --filter '@stll/mobile...' --filter '!stella'";

type BunSetupReview = { problems: string[]; exemptions: string[] };

// `file` is the repo-relative workflow or composite action path; without it
// (fixtures) no listed exemption applies.
const reviewBunSetup = (
  workflow: unknown,
  name: string,
  job: Record<string, unknown>,
  file: string | undefined,
): BunSetupReview => {
  const steps = flattenWorkflowSteps(job["steps"] ?? []);
  const key = file === undefined ? undefined : `${file}#${name}`;
  const review: BunSetupReview = { problems: [], exemptions: [] };
  if (
    steps.some(setsBunNoCache) &&
    !usesDefaultCacheScope(workflow) &&
    !inPublishChain(workflow, job)
  ) {
    if (key !== undefined && key in CACHE_FREE_BUN_JOBS) {
      review.exemptions.push(key);
    } else {
      review.problems.push(
        `job '${name}': oven-sh/setup-bun no-cache: true only turns off the cached Bun executable (setup-bun has no package cache), so every run downloads Bun from GitHub releases and fails whenever they do; drop it, or list the job in CACHE_FREE_BUN_JOBS (scripts/workflow-cache-policy.ts) with why it must restore no cache`,
      );
    }
  }
  if (
    jobCachePolicy({ workflow, job }) === "install-cache" &&
    steps.some((step) => isBunSetup(step["uses"])) &&
    !steps.some((step) => step["uses"] === CI_INSTALL_ACTION)
  ) {
    const expected =
      key === undefined ? undefined : MOBILE_INSTALL_COUNTS.get(key);
    if (expected !== undefined) {
      const installs = steps
        .map((step) => step["run"])
        .filter(
          (run) =>
            typeof run === "string" && /\bbun\s+(?:install|i|add)\b/u.test(run),
        );
      if (
        installs.length !== expected ||
        installs.some((run) => run !== MOBILE_INSTALL)
      ) {
        review.problems.push(
          `job '${name}': expected ${expected} mobile installs using ${MOBILE_INSTALL}`,
        );
      }
    } else if (
      steps.some((step) => String(step["uses"]).startsWith(SETUP_BUN_CACHED))
    ) {
      return review;
    } else if (key !== undefined && key in UNSTORED_BUN_JOBS) {
      review.exemptions.push(key);
    } else {
      review.problems.push(
        `job '${name}': raw Bun setup needs the shared install-cache action`,
      );
    }
  }
  return review;
};

/** Listed Bun setup exemptions the committed workflow or action still needs. */
export const usedBunSetupExemptions = (file: string, workflow: unknown) =>
  !isRecord(workflow) || !isRecord(workflow["jobs"])
    ? []
    : Object.entries(workflow["jobs"]).flatMap(([name, job]) =>
        isRecord(job)
          ? reviewBunSetup(workflow, name, job, file).exemptions
          : [],
      );

export const BUN_SETUP_EXEMPTIONS = [
  ...Object.keys(CACHE_FREE_BUN_JOBS),
  ...Object.keys(UNSTORED_BUN_JOBS),
];

export const CACHE_SAVE_EXEMPTIONS = Object.keys(UNGUARDED_CACHE_SAVES);

/** Listed unguarded cache saves the committed workflow or action still needs. */
export const usedCacheSaveExemptions = (file: string, workflow: unknown) =>
  !isRecord(workflow) || !isRecord(workflow["jobs"])
    ? []
    : Object.entries(workflow["jobs"]).flatMap(([name, job]) =>
        isRecord(job)
          ? flattenWorkflowSteps(job["steps"] ?? []).flatMap(
              (step) => reviewCacheSave({ name, job, step, file }).exemptions,
            )
          : [],
      );

/** The rollout that holds main-only saves to changed jobs first. */
export const MAIN_ONLY_CACHE_SAVE_GUARD = "main-only-cache-saves";

/**
 * The lines of a job's block in a workflow, or of the whole file for a
 * composite action, which is one job here.
 */
export const jobLines = (source: string, name: string): number[] => {
  const lines = source.split("\n");
  const all = lines.map((_, index) => index + 1);
  const jobs = lines.findIndex((line) => line.startsWith("jobs:"));
  const start = lines.findIndex(
    (line, index) => index > jobs && line.trimEnd() === `  ${name}:`,
  );
  if (jobs === -1 || start === -1) {
    return all;
  }
  const end = lines.findIndex(
    (line, index) => index > start && /^ {0,2}[^\s#]/u.test(line),
  );
  return all.slice(start, end === -1 ? undefined : end);
};

/**
 * `enforcesCacheSaves` narrows only the main-only rule for ordinary jobs, by
 * job id, while it rolls out; every other rule always applies.
 */
export const workflowCacheProblems = (
  workflow: unknown,
  file?: string,
  enforcesCacheSaves: (job: string) => boolean = () => true,
): string[] => {
  if (!isRecord(workflow) || !isRecord(workflow["jobs"])) {
    return [];
  }
  return Object.entries(workflow["jobs"]).flatMap(([name, job]) => {
    if (!isRecord(job)) {
      return [];
    }
    const bunSetup = reviewBunSetup(workflow, name, job, file).problems;
    const policy = jobCachePolicy({ workflow, job });
    const reusable = typeof job["uses"] === "string" ? job["uses"] : null;
    if (policy === "default-scope" && reusable !== null) {
      if (reusable in REVIEWED_REUSABLE_WORKFLOWS) {
        return [];
      }
      // A stella-shared bump moves the call but not this per-SHA review.
      const shift = Object.keys(REVIEWED_REUSABLE_WORKFLOWS)
        .map((reviewed) => stellaSharedShift(reviewed, reusable))
        .find((candidate) => candidate !== undefined);
      return [
        `job '${name}' calls ${reusable}, which is not reviewed for cache use${
          shift === undefined
            ? ""
            : `; ${stellaSharedBumpSteps(shift, "scripts/workflow-cache-policy.ts (REVIEWED_REUSABLE_WORKFLOWS)")}`
        }`,
      ];
    }
    const steps = flattenWorkflowSteps(job["steps"] ?? []);
    const stepProblems = steps.flatMap((step: unknown) => {
      if (!isRecord(step)) {
        return [];
      }
      const uses = typeof step["uses"] === "string" ? step["uses"] : "";
      const inputs = isRecord(step["with"]) ? step["with"] : {};
      if (hasGhaBuildkitCacheExport(step)) {
        return enforcesCacheSaves(name)
          ? [`job '${name}': ${GHA_BUILDKIT_CACHE_EXPORT_PROBLEM}`]
          : [];
      }
      if (uses === CI_INSTALL_ACTION && policy !== "install-cache") {
        return [
          `job '${name}': scoped install cache is forbidden by ${policy} policy`,
        ];
      }
      if (
        uses.startsWith("stella/.github/actions/setup-bun-cached@") &&
        inputs["install-cache"] !== "none"
      ) {
        // Unpacking the archive takes longer than downloading the packages.
        return [`job '${name}': set install-cache: none on the Bun setup`];
      }
      const path = typeof inputs["path"] === "string" ? inputs["path"] : "";
      const bunStore = path.split(/\r?\n/u).some((entry) => {
        const segments = entry.trim().split(/[\\/]/u).filter(Boolean);
        return segments.some((segment, index) => {
          if (segment !== ".bun") {
            return false;
          }
          if (index === segments.length - 1) {
            return true;
          }
          if (segments.at(index + 1) !== "install") {
            return false;
          }
          return (
            index === segments.length - 2 || segments.at(index + 2) === "cache"
          );
        });
      });
      if (bunStore && uses.startsWith("actions/cache@")) {
        return [`job '${name}': split Bun cache restore from main-only save`];
      }
      if (
        bunStore &&
        uses.startsWith("actions/cache/save@") &&
        step["if"] !== MAIN_ONLY_BUN_CACHE_SAVE
      ) {
        return [`job '${name}': Bun install cache saves must be main-only`];
      }
      if (policy === "install-cache" && savesBunPerRef(job, step)) {
        return [
          `job '${name}': Windows and macOS jobs set Bun up with setup-bun-cached and executable-cache: warm, so main alone saves the executable`,
        ];
      }
      if (policy === "install-cache") {
        // reviewBunSetup owns raw Bun setup in ordinary jobs.
        const { problems } = reviewCacheSave({ name, job, step, file });
        return problems.length === 0 || enforcesCacheSaves(name)
          ? problems
          : [];
      }
      if (policy === "publish-chain") {
        return /setup-bun-cached@|^actions\/cache(?:\/[^@]+)?@/u.test(uses)
          ? [`job '${name}': ${uses} changes publishing dependency policy`]
          : [];
      }
      if (policy === "cold-install") {
        return /setup-bun-cached@|^actions\/cache(?:\/[^@]+)?@/u.test(uses)
          ? [`job '${name}': ${uses} bypasses cold registry downloads`]
          : [];
      }
      // Existing no-cache runtime jobs may use their local release helpers;
      // default-scope jobs keep the existing fail-closed local-action rule.
      const reason =
        policy === "no-cache" && uses.startsWith("./") ? null : cacheSave(step);
      return reason === null ? [] : [`job '${name}': ${reason}`];
    });
    return [...bunSetup, ...stepProblems];
  });
};
