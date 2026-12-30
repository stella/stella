// Runs before installing mobile dependencies. A preview uses production's API.
import { execFileSync } from "node:child_process";
import { appendFileSync, copyFileSync, mkdirSync } from "node:fs";
import path from "node:path";

import {
  readApiDeployment,
  readDeploymentProbePolicy,
} from "./check-api-deployment";
import {
  git,
  newestEligible,
  PreviewInputError,
  samePhone,
  serverMatches,
} from "./mobile-preview-scope";

const sha = /^[0-9a-f]{40}$/u;
const stable = /^v\d+\.\d+\.\d+$/u;
const repo = "stella/stella";
const github = (...args: string[]) =>
  execFileSync(
    "bash",
    [path.join(import.meta.dir, "gh-retry.sh"), "api", ...args],
    { encoding: "utf-8", maxBuffer: 8 * 1024 * 1024 },
  ).trim();

const readyCommit = async () => {
  const probe = await readApiDeployment({
    url: new URL("https://api.stll.app/ready"),
    expectedEnvironment: "production",
  });
  return probe.statusCode === 200 && probe.status === "ready"
    ? probe.commit
    : undefined;
};

// The first observation selects the release. Require the remaining probes
// just before uploading and stop on the first change of replica version.
export const staysReady = async (
  commit: string,
  read = readyCommit,
  wait = async (ms: number) => {
    await Bun.sleep(ms);
  },
) => {
  const { requiredStableProbes, delayMs } = readDeploymentProbePolicy();
  for (let n = 1; n < requiredStableProbes; n++) {
    await wait(delayMs);
    if ((await read()) !== commit) {
      return false;
    }
  }
  return true;
};

const production = async () => {
  const commit = await readyCommit();
  if (!commit) {
    return undefined;
  }
  const tag = git("tag", "--points-at", commit)
    .split("\n")
    .find((name) => stable.test(name));
  if (!tag || git("rev-parse", `${tag}^{commit}`) !== commit) {
    return undefined;
  }
  const published = github(
    `repos/${repo}/releases/tags/${tag}`,
    "--jq",
    "select(.draft == false and .prerelease == false and .published_at != null) | .tag_name",
  );
  return published === tag ? { tag, commit } : undefined;
};

// Dispatch targets main, so head_sha can be newer than the actual checkout.
// New runs carry the selected SHA in their title. Earlier runs built head_sha.
export const deliveredSha = (row: string, platform = "ios") => {
  const [head, title] = row.split("\t");
  const match =
    /^(?:Release Mobile iOS|Publish Mobile Update)(?: ([0-9a-f]{40}))? preview(?: (ios|android|both))?$/u.exec(
      title ?? "",
    );
  if (!match) {
    if (!title || !/ production(?: ios| android| both)?$/u.test(title)) {
      throw new PreviewInputError("Unknown mobile release title");
    }
    return undefined;
  }
  if ((match[2] ?? "ios") !== platform && match[2] !== "both") {
    return undefined;
  }
  return match[1] ?? head;
};

// A run can fail during invalidation or keychain cleanup after an upload.
// Treat any attempted upload as a lower bound, even if its outcome is unknown.
export const lastDelivery = (
  rows: string,
  platform: string,
  started: (id: string, attempt: string) => boolean,
) => {
  for (const row of rows.split("\n").filter(Boolean)) {
    const [id, attempt, conclusion, head, title] = row.split("\t");
    if (
      !id ||
      !attempt ||
      !head ||
      !title ||
      !/^\d+$/u.test(id) ||
      !/^\d+$/u.test(attempt) ||
      !sha.test(head)
    ) {
      throw new PreviewInputError("Unreadable mobile run");
    }
    const commit = deliveredSha(`${head}\t${title}`, platform);
    // A rerun hides the prior conclusion until it ends, but its prior
    // attempts can already have uploaded.
    const completed =
      conclusion === "active" ? Number(attempt) - 1 : Number(attempt);
    if (
      commit &&
      (conclusion === "success" ||
        (completed > 0 && started(id, String(completed))))
    ) {
      return commit;
    }
  }
  return undefined;
};

// A build takes half an hour, and its run counts as delivered only at the end.
export const deliveriesUnderway = (rows: string, platform: string) => {
  const underway: string[] = [];
  for (const row of rows.split("\n")) {
    const fields = row.split("\t");
    if (fields[2] !== "active") {
      continue;
    }
    const commit = deliveredSha(fields.slice(3).join("\t"), platform);
    if (commit) {
      underway.push(commit);
    }
  }
  return underway;
};

const uploadStarted = (id: string, attempt: string) => {
  for (let number = Number(attempt); number > 0; number--) {
    const status = github(
      `repos/${repo}/actions/runs/${id}/attempts/${number}/jobs`,
      "--jq",
      '.jobs[].steps[]? | select(.name == "Upload to TestFlight" or .name == "Upload the updates, pointers last") | .conclusion',
    );
    if (status && status !== "skipped") {
      return true;
    }
  }
  return false;
};

const deliveries = (platform: string) => {
  const workflows = ["release-mobile-ios.yml", "publish-mobile-update.yml"].map(
    (workflow) => {
      const rows = github(
        `repos/${repo}/actions/workflows/${workflow}/runs?branch=main&event=workflow_dispatch&per_page=100`,
        "--paginate",
        "--jq",
        '.workflow_runs[] | [.id,.run_attempt,(.conclusion // "active"),.head_sha,.display_title] | @tsv',
      );
      const last = lastDelivery(rows, platform, uploadStarted);
      return {
        delivered: last ? [last] : [],
        underway: deliveriesUnderway(rows, platform),
      };
    },
  );
  return {
    delivered: workflows.flatMap(({ delivered }) => delivered),
    underway: workflows.flatMap(({ underway }) => underway),
  };
};

const includes = (head: string, commit: string) =>
  sha.test(commit) && git("merge-base", head, commit) === commit;

type Preview = {
  main: string;
  live: { tag: string; commit: string } | undefined;
  delivered: readonly string[];
  /** Commits a run is delivering now. Only a planner reads them: a delivery
   *  would find itself. */
  underway?: readonly string[];
  requested?: string | undefined;
};

/**
 * `settled`: production and every delivery were read, and no preview is left to
 * send. `blocked`: whether one is outstanding is unknown, or it cannot go out.
 */
type Choice =
  | { status: "ready"; candidate: string; reason: string }
  | { status: "settled" | "blocked"; candidate?: never; reason: string };

export const choosePreview = ({
  main,
  live,
  delivered,
  underway = [],
  requested,
}: Preview): Choice => {
  if (!live || !stable.test(live.tag)) {
    return {
      status: "blocked",
      reason: "Preview waits for a published production server.",
    };
  }
  const newest = newestEligible(live.commit, main);
  const wait = `Preview waits for server changes after ${live.tag}.`;
  if (!newest) {
    // A requested commit did fit when it was planned, so the server changed
    // since and this preview is unsent.
    return { status: requested ? "blocked" : "settled", reason: wait };
  }
  const candidate = requested ?? newest;
  if (
    !includes(main, candidate) ||
    !samePhone(candidate, newest) ||
    (candidate !== newest && !serverMatches(live.commit, candidate))
  ) {
    // A newer phone change has its own plan. Any other mismatch, such as a
    // server that went back a version, leaves this preview unsent.
    const superseded =
      includes(newest, candidate) && !samePhone(candidate, newest);
    return { status: superseded ? "settled" : "blocked", reason: wait };
  }
  let latest: string | undefined;
  for (const prior of delivered) {
    if (!includes(candidate, prior)) {
      return {
        status: "blocked",
        reason:
          "A newer preview was delivered. Check the server release before continuing.",
      };
    }
    if (!latest || includes(prior, latest)) {
      latest = prior;
    }
  }
  if (latest && samePhone(latest, candidate)) {
    return {
      status: "settled",
      reason: newest === main ? "This preview was already delivered." : wait,
    };
  }
  // One the server has moved past will not upload, so it does not count.
  if (
    underway.some(
      (commit) =>
        includes(main, commit) &&
        samePhone(commit, candidate) &&
        (commit === newest || serverMatches(live.commit, commit)),
    )
  ) {
    return {
      status: "settled",
      reason: "This preview is already being delivered.",
    };
  }
  return {
    status: "ready",
    candidate,
    reason: `Preview ${candidate} matches server ${live.tag}.`,
  };
};

// The selected snapshot can predate the planner. Keep the same gate for
// the upload even after switching to that snapshot.
const keepGate = (temp: string) => {
  for (const file of [
    "scripts/mobile-preview.ts",
    "scripts/mobile-preview-scope.ts",
    "scripts/landing-deploy-scope.ts",
    "scripts/check-api-deployment.ts",
    "scripts/api-health.ts",
    "scripts/gh-retry.sh",
    "scripts/retry.sh",
    "apps/api/src/deploy-env-contract.ts",
    "apps/api/src/db-components.ts",
  ]) {
    const target = path.join(temp, "preview", file);
    mkdirSync(path.dirname(target), { recursive: true });
    copyFileSync(file, target);
  }
};

const check = async (): Promise<Choice> => {
  const stage = process.argv[2];
  const expected = process.argv[3];
  const main = git("rev-parse", "origin/main");
  if (
    stage === "plan" &&
    !expected &&
    process.env["GITHUB_EVENT_NAME"] === "workflow_dispatch"
  ) {
    const candidate = process.env["GITHUB_SHA"];
    const reason = "Manual plan only.";
    return candidate
      ? { status: "ready", candidate, reason }
      : { status: "blocked", reason };
  }
  const live = await production();
  const promotion = stage === "plan" ? expected : undefined;
  if (promotion && live && promotion !== live.tag) {
    return {
      status: "blocked",
      reason: "The completed release is not the live server.",
    };
  }
  const platform = process.argv[4];
  const { delivered, underway } = live
    ? deliveries(platform === "android" ? "android" : "ios")
    : { delivered: [], underway: [] };

  const result = choosePreview({
    main,
    live,
    delivered,
    underway: stage === "plan" || stage === "dispatch" ? underway : [],
    requested:
      stage === "plan" ? undefined : expected || process.env["GITHUB_SHA"],
  });
  if (live && platform === "both") {
    const android = choosePreview({
      main,
      live,
      delivered: deliveries("android").delivered,
      requested: expected || process.env["GITHUB_SHA"],
    });
    if (android.status !== result.status) {
      return {
        status: "blocked",
        reason:
          "Preview delivery differs by platform. Select the outstanding platform separately.",
      };
    }
  }
  if (stage === "checkout" && result.candidate) {
    const temp = process.env["RUNNER_TEMP"];
    if (!temp) {
      return { status: "blocked", reason: "Missing runner directory." };
    }
    keepGate(temp);
    git("checkout", "--quiet", "--detach", result.candidate);
  }
  if (stage === "upload" && git("rev-parse", "HEAD") !== result.candidate) {
    return result.candidate
      ? { status: "blocked", reason: "Preview checkout changed." }
      : result;
  }
  if (
    stage === "upload" &&
    live &&
    result.candidate &&
    !(await staysReady(live.commit))
  ) {
    return {
      status: "blocked",
      reason: "Preview waits for a consistent production version.",
    };
  }
  return result;
};

// Checkout and upload runs are delivery receipts, so they succeed only with a
// candidate. A dispatch also ends cleanly when nothing is left to send. A plan
// only reports.
export const stageSucceeds = (
  stage: string | undefined,
  { status }: Pick<Choice, "status">,
) =>
  status === "ready" ||
  stage === "plan" ||
  (stage === "dispatch" && status === "settled");

if (import.meta.main) {
  const result = await check().catch((): Choice => ({
    status: "blocked",
    reason:
      "Preview waits for a readable production version, release history and workspace graph.",
  }));
  console.log(result.reason);
  appendFileSync(
    process.env["GITHUB_STEP_SUMMARY"] ?? "/dev/stdout",
    `${result.reason}\n`,
  );
  if (result.candidate) {
    appendFileSync(
      process.env["GITHUB_OUTPUT"] ?? "/dev/stdout",
      `candidate=${result.candidate}\n`,
    );
  } else {
    console.log(`::notice::${result.reason}`);
  }
  if (!stageSucceeds(process.argv[2], result)) {
    process.exitCode = 1;
  }
}
