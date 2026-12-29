import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";

import { dequeueEntry } from "./check-merge-group-hold.mjs";

// A pull request whose merge group failed keeps its place until every entry
// ahead of it has left, and the entries behind it are only then rebuilt. This
// trial takes it out earlier, when nothing ahead can be the cause. Whatever is
// unclear stays in the queue, where GitHub removes or rebuilds it itself.

/** The trial does nothing from this moment on, whatever the variable says. */
export const TRIAL_END =
  Date.parse("2026-12-30T00:00:00Z") + 7 * 24 * 60 * 60 * 1000;
/** Entries that fail on one cause often fail within a minute of each other. */
export const SETTLE_MS = 90_000;
const FOLLOWER_WAIT_MS = 180_000;
const FOLLOWER_POLL_MS = 10_000;

class QueueTrialError extends Error {
  override name = "QueueTrialError";
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const field = (value: unknown, ...keys: string[]): unknown => {
  let current = value;
  for (const key of keys) {
    if (!isRecord(current) || !(key in current)) {
      throw new QueueTrialError(`GitHub response has no ${keys.join(".")}`);
    }
    current = current[key];
  }
  return current;
};

const text = (value: unknown, ...keys: string[]): string => {
  const found = field(value, ...keys);
  if (typeof found !== "string" || found === "") {
    throw new QueueTrialError(`${keys.join(".")} is not text`);
  }
  return found;
};

const count = (value: unknown, ...keys: string[]): number => {
  const found = field(value, ...keys);
  if (typeof found !== "number" || !Number.isSafeInteger(found)) {
    throw new QueueTrialError(`${keys.join(".")} is not a whole number`);
  }
  return found;
};

const list = (value: unknown, ...keys: string[]): unknown[] => {
  const found = field(value, ...keys);
  if (!Array.isArray(found)) {
    throw new QueueTrialError(`${keys.join(".")} is not a list`);
  }
  return found;
};

type QueueEntry = {
  id: string;
  pullRequestId: string;
  number: number;
  position: number;
  state: string;
  /** Null until GitHub builds the entry's merge group. */
  group: { base: string; head: string } | null;
};

export type MergeQueue = { mainHead: string; entries: QueueEntry[] };

export const parseMergeQueue = (response: unknown): MergeQueue => {
  if (isRecord(response) && response["errors"] !== undefined) {
    throw new QueueTrialError("GitHub refused to read the merge queue");
  }
  const repository = field(response, "data", "repository");
  const entries = field(repository, "mergeQueue", "entries");
  if (field(entries, "pageInfo", "hasNextPage") !== false) {
    throw new QueueTrialError("the merge queue is longer than one page");
  }
  return {
    mainHead: text(repository, "ref", "target", "oid"),
    entries: list(entries, "nodes")
      .map((node) => ({
        id: text(node, "id"),
        pullRequestId: text(node, "pullRequest", "id"),
        number: count(node, "pullRequest", "number"),
        position: count(node, "position"),
        state: text(node, "state"),
        group:
          field(node, "baseCommit") === null ||
          field(node, "headCommit") === null
            ? null
            : {
                base: text(node, "baseCommit", "oid"),
                head: text(node, "headCommit", "oid"),
              },
      }))
      .toSorted((left, right) => left.position - right.position),
  };
};

type GroupRun = { id: number; conclusion: string | null };
type RunJob = { name: string; conclusion: string | null };

const conclusion = (value: unknown): string | null =>
  field(value, "conclusion") === null ? null : text(value, "conclusion");

export type QueueReader = {
  queue: () => MergeQueue;
  /** The CI Checks merge-group runs of this head. */
  runs: (head: string) => GroupRun[];
  /** Every job of the run's latest attempt. */
  jobs: (runId: number) => RunJob[];
};

type FailedRun = { id: number; head: string; url: string };

export type Removal = {
  type: "remove";
  entry: QueueEntry;
  /** The entries behind it whose merge groups were already built. */
  followers: { number: number; head: string }[];
  failedJob: string;
  queueLength: number;
};
export type Decision = Removal | { type: "keep"; reason: string };

const keep = (reason: string): Decision => ({ type: "keep", reason });

const RESULT_JOB = "ci-result";
const failedJob = (jobs: RunJob[]): string | undefined => {
  const failed = jobs.filter(
    (job) => job.conclusion === "failure" || job.conclusion === "timed_out",
  );
  return (failed.find(({ name }) => name !== RESULT_JOB) ?? failed.at(0))?.name;
};
const isHealthy = ({ conclusion: value }: { conclusion: string | null }) =>
  value === null ||
  value === "success" ||
  value === "skipped" ||
  value === "neutral";

export const decide = (run: FailedRun, read: QueueReader): Decision => {
  const { mainHead, entries } = read.queue();
  const index = entries.findIndex(({ group }) => group?.head === run.head);
  const entry = entries[index];
  if (entry === undefined) {
    return keep("its merge group is no longer in the queue");
  }
  const label = `#${entry.number}`;
  if (entry.state !== "UNMERGEABLE") {
    return keep(`GitHub reports ${label} as ${entry.state}`);
  }
  const ahead = entries.slice(0, index);
  if (ahead.length === 0) {
    return keep(`${label} is first in the queue`);
  }
  // Each group is built on the one ahead. A broken chain means an entry ahead
  // has just left, so GitHub is about to rebuild this one in place.
  let expectedBase = mainHead;
  for (const { group } of [...ahead, entry]) {
    if (group?.base !== expectedBase) {
      return keep(`the groups up to ${label} are being rebuilt`);
    }
    expectedBase = group.head;
  }
  const failed = failedJob(read.jobs(run.id));
  if (failed === undefined) {
    return keep(`the run of ${label} has no failed job`);
  }
  for (const { number, state, group } of ahead) {
    if (state === "UNMERGEABLE") {
      return keep(`#${number} ahead of ${label} is unmergeable too`);
    }
    const runs = group === null ? [] : read.runs(group.head);
    if (
      runs.length === 0 ||
      !runs.every(isHealthy) ||
      !runs.every(({ id }) => read.jobs(id).every(isHealthy))
    ) {
      return keep(`#${number} ahead of ${label} is not known to be healthy`);
    }
  }
  return {
    type: "remove",
    entry,
    followers: entries
      .slice(index + 1)
      .flatMap(({ number, group }) =>
        group === null ? [] : [{ number, head: group.head }],
      ),
    failedJob: failed,
    queueLength: entries.length,
  };
};

type Clock = { now: () => number; sleep: (ms: number) => Promise<void> };

export type FollowerOutcome = { type: "rebuilt" | "stuck"; text: string };

/** Whether GitHub gave each former follower that is still queued a new run. */
export const watchFollowers = async (
  followers: Removal["followers"],
  read: Pick<QueueReader, "queue" | "runs">,
  clock: Clock,
): Promise<FollowerOutcome> => {
  if (followers.length === 0) {
    return { type: "rebuilt", text: "no followers with a run" };
  }
  const start = clock.now();
  let waiting = followers;
  for (;;) {
    const { entries } = read.queue();
    waiting = waiting.filter(({ number, head }) => {
      const entry = entries.find((candidate) => candidate.number === number);
      if (entry === undefined) {
        return false;
      }
      return (
        entry.group === null ||
        entry.group.head === head ||
        read.runs(entry.group.head).length === 0
      );
    });
    const elapsed = clock.now() - start;
    if (waiting.length === 0) {
      return {
        type: "rebuilt",
        text: `all ${followers.length} followers got a new run or left within ${Math.ceil(elapsed / 1000)} s`,
      };
    }
    if (elapsed >= FOLLOWER_WAIT_MS) {
      return {
        type: "stuck",
        text: `no new run within 3 minutes for ${waiting.map(({ number }) => `#${number}`).join(", ")}`,
      };
    }
    await clock.sleep(FOLLOWER_POLL_MS);
  }
};

export type TrialMode = "observe" | "remove";
export const trialMode = (
  value: string | undefined,
  now: number,
): TrialMode | "off" =>
  now < TRIAL_END && (value === "observe" || value === "remove")
    ? value
    : "off";

const describeRemoval = (
  { entry, failedJob: job, queueLength }: Removal,
  run: FailedRun,
) =>
  `#${entry.number}: \`${job}\` failed in [run ${run.id}](${run.url}); place ${entry.position} of ${queueLength}`;

type TrialOptions = {
  step: "decide" | "remove";
  mode: ReturnType<typeof trialMode>;
  run: FailedRun;
  read: QueueReader;
  dequeue: (entry: QueueEntry) => boolean;
  clock: Clock;
};
export type TrialResult = {
  line: string;
  next: "stop" | "remove" | "fail";
};

export const runTrial = async ({
  step,
  mode,
  run,
  read,
  dequeue,
  clock,
}: TrialOptions): Promise<TrialResult> => {
  if (mode === "off") {
    return { line: "The trial is off.", next: "stop" };
  }
  if (step === "decide") {
    await clock.sleep(SETTLE_MS);
  }
  // The removing step looks again: the queue moves while its token is minted.
  const decision = decide(run, read);
  if (decision.type === "keep") {
    return { line: `Kept: ${decision.reason}.`, next: "stop" };
  }
  const removal = describeRemoval(decision, run);
  if (mode === "observe") {
    return { line: `Would remove ${removal}.`, next: "stop" };
  }
  if (step === "decide") {
    return { line: "", next: "remove" };
  }
  if (!dequeue(decision.entry)) {
    return { line: `GitHub did not remove ${removal}.`, next: "fail" };
  }
  let followers: FollowerOutcome;
  try {
    followers = await watchFollowers(decision.followers, read, clock);
  } catch {
    followers = { type: "stuck", text: "followers could not be read" };
  }
  return {
    line: `Removed ${removal}; ${followers.text}.`,
    next: followers.type === "stuck" ? "fail" : "stop",
  };
};

const QUEUE_QUERY = `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    ref(qualifiedName: "refs/heads/main") { target { oid } }
    mergeQueue(branch: "main") {
      entries(first: 100) {
        pageInfo { hasNextPage }
        nodes {
          id position state
          baseCommit { oid }
          headCommit { oid }
          pullRequest { id number }
        }
      }
    }
  }
}`;

const env = (name: string): string => {
  const value = process.env[name];
  if (value === undefined || value === "") {
    throw new QueueTrialError(`${name} is not set`);
  }
  return value;
};

const gh = (args: string[], token: string): unknown =>
  JSON.parse(
    execFileSync("bash", ["scripts/gh-retry.sh", "api", ...args], {
      encoding: "utf-8",
      env: { ...process.env, GH_TOKEN: token },
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "inherit"],
      timeout: 60_000,
    }),
  );

const githubReader = (repository: string, token: string): QueueReader => {
  const [owner = "", name = ""] = repository.split("/");
  return {
    queue: () =>
      parseMergeQueue(
        gh(
          [
            "graphql",
            "-f",
            `query=${QUEUE_QUERY}`,
            "-f",
            `owner=${owner}`,
            "-f",
            `name=${name}`,
          ],
          token,
        ),
      ),
    runs: (head) =>
      list(
        gh(
          [
            `repos/${repository}/actions/workflows/ci.yml/runs?event=merge_group&head_sha=${head}&per_page=100`,
          ],
          token,
        ),
        "workflow_runs",
      ).map((run) => ({ id: count(run, "id"), conclusion: conclusion(run) })),
    jobs: (runId) => {
      const pages = gh(
        [
          `repos/${repository}/actions/runs/${runId}/jobs?per_page=100`,
          "--paginate",
          "--slurp",
        ],
        token,
      );
      if (!Array.isArray(pages)) {
        throw new QueueTrialError("the job pages are not a list");
      }
      const jobs = pages.flatMap((page) => list(page, "jobs"));
      if (jobs.length === 0 || jobs.length < count(pages[0], "total_count")) {
        throw new QueueTrialError(`the job list of run ${runId} is incomplete`);
      }
      return jobs.map((job) => ({
        name: text(job, "name"),
        conclusion: conclusion(job),
      }));
    },
  };
};

if (import.meta.main) {
  const step = process.argv[2];
  if (step !== "decide" && step !== "remove") {
    throw new QueueTrialError("usage: failed-queue-entry.ts <decide|remove>");
  }
  const event: unknown = JSON.parse(
    readFileSync(env("GITHUB_EVENT_PATH"), "utf-8"),
  );
  const { line, next } = await runTrial({
    step,
    mode: trialMode(process.env["TRIAL_MODE"], Date.now()),
    run: {
      id: count(event, "workflow_run", "id"),
      head: text(event, "workflow_run", "head_sha"),
      url: text(event, "workflow_run", "html_url"),
    },
    read: githubReader(env("GITHUB_REPOSITORY"), env("GH_TOKEN")),
    dequeue: ({ id, pullRequestId }) =>
      dequeueEntry({
        pullRequestId,
        entryId: id,
        graphql: ({ query, id: node }) =>
          gh(
            ["graphql", "-f", `query=${query}`, "-f", `id=${node}`],
            env("DEQUEUE_TOKEN"),
          ),
      }),
    clock: { now: Date.now, sleep: Bun.sleep },
  });
  if (line !== "") {
    process.stdout.write(`${line}\n`);
    appendFileSync(env("GITHUB_STEP_SUMMARY"), `${line}\n`);
  }
  appendFileSync(env("GITHUB_OUTPUT"), `remove=${String(next === "remove")}\n`);
  if (next === "fail") {
    process.exitCode = 1;
  }
}
