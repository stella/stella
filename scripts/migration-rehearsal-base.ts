/**
 * Names the release the migration rehearsal upgrades from: the one production
 * serves now. `choose` runs before the rehearsal, `confirm` after it.
 *
 * Only this script asks production. The committed release record
 * (`resolve-promoted-release.ts`) gains a release with the next release pull
 * request, so it runs one release behind; other checks read it on purpose, and
 * a repository other than stella/stella, whose production this is not, does too.
 *
 * Nothing falls back to that record here: without a usable answer the
 * rehearsal needs MIGRATION_REHEARSAL_BASE, a repository variable that names a
 * stable tag and expires within a day, or it does not start.
 */
import { panic } from "better-result";
import { appendFileSync, readFileSync } from "node:fs";
import path from "node:path";

import { parseHealthCommit } from "./api-health";
import {
  selectPromotedRelease,
  STABLE_RELEASE_TAG,
} from "./promoted-release-policy";

export const PRODUCTION_REPOSITORY = "stella/stella";
export const PRODUCTION_READY_URL = "https://api.stll.app/ready";
export const RELEASE_RECORD =
  "apps/landing/src/data/changelog-release-dates.json";
export const BASE_VARIABLE = "MIGRATION_REHEARSAL_BASE";

const READ_INTERVAL_MS = 10_000;
/** How long reads may disagree or fail before the rehearsal is refused. */
export const CHOOSE_DEADLINE_MS = 4 * 60_000;
export const CONFIRM_DEADLINE_MS = 60_000;
const OVERRIDE_LIMIT_MS = 24 * 60 * 60_000;
const OVERRIDE_PATTERN =
  /^(v\d+\.\d+\.\d+) until (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z)$/u;
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

export type Reading =
  { type: "commit"; commit: string } | { type: "unusable"; reason: string };

export type Served =
  | Reading
  /** Reads kept naming different commits: a rollout is under way. */
  | { type: "moving"; commits: readonly string[] };

export type Base = {
  ref: string;
  /** Empty for the committed record, which names no commit. */
  commit: string;
  source: "production" | "variable" | "record";
};

export type Choice =
  | { type: "base"; base: Base; note: string }
  | { type: "refused"; reason: string };

export type Confirmation = {
  type: "same" | "warning" | "refused";
  message: string;
};

const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/** What one answer of the readiness endpoint says about production. */
export const parseReadiness = (text: string): Reading => {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch (error) {
    return {
      type: "unusable",
      reason: `the answer is not JSON: ${messageOf(error)}`,
    };
  }
  const field = (name: string): unknown =>
    typeof body === "object" && body !== null
      ? Reflect.get(body, name)
      : undefined;
  const environment = field("deployEnvironment");
  if (environment !== "production") {
    const named =
      typeof environment === "string" ? environment : "an unnamed environment";
    return {
      type: "unusable",
      reason: `the answer is from ${named}, not production`,
    };
  }
  if (field("status") !== "ok") {
    return { type: "unusable", reason: "production is not ready" };
  }
  const commit = parseHealthCommit(body);
  return commit === undefined
    ? { type: "unusable", reason: "the answer names no full commit" }
    : { type: "commit", commit };
};

type SettleOptions = {
  read: () => Reading;
  wait: (ms: number) => Promise<void>;
  now: () => number;
  deadlineMs: number;
};

/** Reads until two in a row name the same commit, or the deadline. */
export const readServed = async ({
  read,
  wait,
  now,
  deadlineMs,
}: SettleOptions): Promise<Served> => {
  const start = now();
  const commits = new Set<string>();
  let previous: string | undefined;
  let reason = "only one read answered";
  for (;;) {
    const reading = read();
    if (reading.type === "commit") {
      if (reading.commit === previous) {
        return reading;
      }
      previous = reading.commit;
      commits.add(reading.commit);
    } else {
      previous = undefined;
      reason = reading.reason;
    }
    if (now() - start + READ_INTERVAL_MS > deadlineMs) {
      return commits.size > 1
        ? { type: "moving", commits: [...commits] }
        : { type: "unusable", reason };
    }
    // Sequential on purpose: the reads must be apart in time.
    await wait(READ_INTERVAL_MS);
  }
};

/** Stable tags and the commits they name, from `git ls-remote --tags`. */
export const parseStableTags = (
  listing: string,
): ReadonlyMap<string, string> => {
  const tags = new Map<string, string>();
  for (const line of listing.split("\n")) {
    const [object, ref] = line.split("\t");
    const name = ref?.replace("refs/tags/", "");
    if (object === undefined || name === undefined) {
      continue;
    }
    // An annotated tag is listed twice; `^{}` names its commit and comes last.
    const tag = name.replace(/\^\{\}$/u, "");
    if (STABLE_RELEASE_TAG.test(tag)) {
      tags.set(tag, object);
    }
  }
  return tags;
};

type OverrideOptions = {
  value: string;
  now: number;
  tags: ReadonlyMap<string, string>;
};

const chooseOverride = ({
  value,
  now,
  tags,
}: OverrideOptions): Choice | { type: "unset" } => {
  if (value === "") {
    return { type: "unset" };
  }
  const refused = (reason: string): Choice => ({
    type: "refused",
    reason: `${BASE_VARIABLE} ${reason}`,
  });
  const match = OVERRIDE_PATTERN.exec(value);
  const ref = match?.[1];
  const until = match?.[2];
  const expires = Date.parse(until ?? "");
  if (
    ref === undefined ||
    until === undefined ||
    !Number.isFinite(expires) ||
    new Date(expires).toISOString().slice(0, 19) !== until.slice(0, 19)
  ) {
    return refused(
      `must read "vX.Y.Z until YYYY-MM-DDTHH:MM:SSZ", not "${value}"`,
    );
  }
  if (expires <= now) {
    return refused(`expired at ${until}`);
  }
  if (expires > now + OVERRIDE_LIMIT_MS) {
    return refused(`expires more than 24 hours ahead, at ${until}`);
  }
  const commit = tags.get(ref);
  return commit === undefined
    ? refused(`names ${ref}, which is no release tag`)
    : {
        type: "base",
        base: { ref, commit, source: "variable" },
        note: `${BASE_VARIABLE} names ${ref} until ${until}`,
      };
};

type ChooseOptions = {
  repository: string;
  override: string;
  now: () => number;
  readRecord: () => unknown;
  readServed: () => Promise<Served>;
  /** Null when the tags cannot be listed. */
  listTags: () => ReadonlyMap<string, string> | null;
};

export const chooseBase = async ({
  repository,
  override,
  now,
  readRecord,
  readServed: serve,
  listTags,
}: ChooseOptions): Promise<Choice> => {
  if (repository !== PRODUCTION_REPOSITORY) {
    const recorded = selectPromotedRelease(readRecord());
    return recorded.status === "resolved"
      ? {
          type: "base",
          base: { ref: recorded.ref, commit: "", source: "record" },
          note: `${repository || "this checkout"} is not ${PRODUCTION_REPOSITORY}: the committed release record names the base, production was not asked`,
        }
      : { type: "refused", reason: recorded.message };
  }
  const served = await serve();
  if (served.type === "moving") {
    return {
      type: "refused",
      reason: `production keeps changing between ${served.commits.join(" and ")}: a rollout is under way, run this again after it`,
    };
  }
  const tags = listTags();
  if (tags === null) {
    return { type: "refused", reason: "the release tags cannot be listed" };
  }
  let reason: string;
  if (served.type === "commit") {
    const [ref, ...others] = [...tags]
      .filter(([, commit]) => commit === served.commit)
      .map(([tag]) => tag);
    if (ref !== undefined && others.length === 0) {
      return {
        type: "base",
        base: { ref, commit: served.commit, source: "production" },
        note: "production serves it",
      };
    }
    reason = `production serves ${served.commit}, which ${ref === undefined ? "no stable release tag names" : `${[ref, ...others].join(" and ")} name`}`;
  } else {
    ({ reason } = served);
  }
  const chosen = chooseOverride({ value: override, now: now(), tags });
  switch (chosen.type) {
    case "unset":
      return {
        type: "refused",
        reason: `production gives no usable answer (${reason}) and ${BASE_VARIABLE} is not set`,
      };
    case "refused":
      return {
        type: "refused",
        reason: `production gives no usable answer (${reason}) and ${chosen.reason}`,
      };
    case "base":
      return {
        ...chosen,
        note: `production gives no usable answer (${reason}); ${chosen.note}`,
      };
    default:
      chosen satisfies never;
      return panic("Unhandled rehearsal base choice");
  }
};

type ConfirmOptions = {
  base: Base;
  releaseCandidate: boolean;
  readServed: (deadlineMs: number) => Promise<Served>;
};

/** Whether production still serves the release the rehearsal started from. */
export const confirmBase = async ({
  base,
  releaseCandidate,
  readServed: serve,
}: ConfirmOptions): Promise<Confirmation> => {
  if (base.source === "record") {
    return { type: "same", message: "production was not asked" };
  }
  // Only a release candidate is refused here, so only it waits out a short
  // outage: giving up early would throw the whole rehearsal away.
  const served = await serve(
    releaseCandidate ? CHOOSE_DEADLINE_MS : CONFIRM_DEADLINE_MS,
  );
  if (served.type === "commit" && served.commit === base.commit) {
    return { type: "same", message: `production still serves ${base.ref}` };
  }
  // The variable stands in for an answer nobody could read before either.
  if (served.type === "unusable" && base.source === "variable") {
    return {
      type: "warning",
      message: `production still gives no usable answer (${served.reason}); ${base.ref} comes from ${BASE_VARIABLE}. Deploy must compare the base with the served release by hand before promoting`,
    };
  }
  let observed: string;
  switch (served.type) {
    case "commit":
      observed = `production now serves ${served.commit}`;
      break;
    case "moving":
      observed = "production is changing";
      break;
    case "unusable":
      observed = `production no longer gives a usable answer (${served.reason})`;
      break;
    default:
      served satisfies never;
      return panic("Unhandled production answer");
  }
  const message = `${observed}, but this rehearsal started from ${base.ref} (${base.commit})`;
  return releaseCandidate
    ? {
        type: "refused",
        message: `${message}: a release candidate must be rehearsed from the served release, run this again`,
      }
    : { type: "warning", message };
};

const retried = (seconds: number, ...command: string[]) => {
  const run = Bun.spawnSync(
    ["bash", path.join(import.meta.dir, "retry.sh"), ...command],
    {
      env: {
        ...process.env,
        RETRY_ATTEMPTS: "2",
        RETRY_DELAYS_SECONDS: "5",
        RETRY_ATTEMPT_TIMEOUT_SECONDS: String(seconds),
        // The caller reports the outcome once, for all reads.
        RETRY_FAILURE_LEVEL: "warning",
      },
      maxBuffer: MAX_OUTPUT_BYTES,
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  return {
    ok: run.exitCode === 0,
    stdout: run.stdout.toString(),
    stderr: run.stderr.toString().trim(),
  };
};

export const readProduction = (): Reading => {
  const answer = retried(
    15,
    "curl",
    "--fail",
    "--silent",
    "--show-error",
    "--max-time",
    "10",
    PRODUCTION_READY_URL,
  );
  return answer.ok
    ? parseReadiness(answer.stdout)
    : {
        type: "unusable",
        reason:
          answer.stderr
            .split("\n")
            .find((line) => line.startsWith("curl:"))
            ?.trim() ?? "production did not answer",
      };
};

const listStableTags = () => {
  const listing = retried(
    30,
    "git",
    "ls-remote",
    "--tags",
    `https://github.com/${PRODUCTION_REPOSITORY}.git`,
    "refs/tags/v*",
  );
  if (!listing.ok) {
    process.stderr.write(`${listing.stderr}\n`);
    return null;
  }
  return parseStableTags(listing.stdout);
};

const productionWithin = (deadlineMs: number) => async () =>
  readServed({
    read: readProduction,
    wait: async (ms) => {
      await Bun.sleep(ms);
    },
    now: Date.now,
    deadlineMs,
  });

const append = (file: string | undefined, text: string) => {
  if (file) {
    appendFileSync(file, `${text}\n`);
  }
};

const annotate = (level: "error" | "warning" | "notice", message: string) => {
  // Command data escaping: the message must not end the annotation.
  const data = message
    .replaceAll("%", "%25")
    .replaceAll("\r", "%0D")
    .replaceAll("\n", "%0A");
  console.log(`::${level} title=Migration rehearsal base::${data}`);
};

const isSource = (value: string): value is Base["source"] =>
  ["production", "variable", "record"].includes(value);

const choose = async (): Promise<number> => {
  const summary = process.env["GITHUB_STEP_SUMMARY"];
  const chosen = await chooseBase({
    repository: process.env["GITHUB_REPOSITORY"] ?? "",
    override: process.env[BASE_VARIABLE]?.trim() ?? "",
    now: Date.now,
    readRecord: () => JSON.parse(readFileSync(RELEASE_RECORD, "utf-8")),
    readServed: productionWithin(CHOOSE_DEADLINE_MS),
    listTags: listStableTags,
  });
  switch (chosen.type) {
    case "refused":
      annotate("error", chosen.reason);
      append(summary, `**Migration rehearsal not started:** ${chosen.reason}`);
      return 1;
    case "base": {
      const { ref, commit, source } = chosen.base;
      annotate(
        source === "variable" ? "warning" : "notice",
        `${ref}: ${chosen.note}`,
      );
      append(
        summary,
        [
          `### Migration rehearsal base: ${ref}`,
          "",
          ...(source === "variable"
            ? ["> [!WARNING]", `> Named by hand: ${chosen.note}`]
            : [chosen.note]),
          "",
          `Source: ${source}. Commit: ${commit || "not named"}.`,
        ].join("\n"),
      );
      append(
        process.env["GITHUB_OUTPUT"],
        `ref=${ref}\ncommit=${commit}\nsource=${source}`,
      );
      return 0;
    }
    default:
      chosen satisfies never;
      return panic("Unhandled rehearsal base choice");
  }
};

const confirm = async (): Promise<number> => {
  const source = process.env["REHEARSED_SOURCE"] ?? "";
  const ref = process.env["REHEARSED_REF"] ?? "";
  if (!isSource(source) || !STABLE_RELEASE_TAG.test(ref)) {
    annotate("error", "the rehearsed base is not known");
    return 1;
  }
  const { type, message } = await confirmBase({
    base: { ref, commit: process.env["REHEARSED_COMMIT"] ?? "", source },
    releaseCandidate: process.env["RELEASE_CANDIDATE"] === "true",
    readServed: async (deadlineMs) => await productionWithin(deadlineMs)(),
  });
  const level = {
    same: "notice",
    warning: "warning",
    refused: "error",
  } as const;
  annotate(level[type], message);
  append(
    process.env["GITHUB_STEP_SUMMARY"],
    type === "same"
      ? `After the rehearsal: ${message}.`
      : `> [!WARNING]\n> ${message}`,
  );
  return type === "refused" ? 1 : 0;
};

if (import.meta.main) {
  const command = process.argv.at(2);
  if (command === "choose") {
    process.exitCode = await choose();
  } else if (command === "confirm") {
    process.exitCode = await confirm();
  } else {
    console.error(
      "Usage: bun scripts/migration-rehearsal-base.ts choose|confirm",
    );
    process.exitCode = 2;
  }
}
