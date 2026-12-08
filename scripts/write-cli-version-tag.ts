#!/usr/bin/env bun

// Release step: the CLI's version tag, written once production serves the
// release.
//
// publish-npm.yml publishes the CLI from the release commit, and its release
// workflow creates the package's version tag (`@stll/cli@X.Y.Z`) on that
// commit when none exists. That ref write runs after the release PR has
// landed and has been refused. release.yml's publish-release job runs this
// script right after the production promote, so the tag is already there
// when the publish runs.
//
// A release writes the tag only when it introduces the CLI version: the
// newest promoted release below it (selectPromotedReleaseBelow, from the
// release publication manifest at the release commit) carried another one.
// A version an earlier promoted release carried belongs to that release. An
// unpromoted release never reaches this step, so its CLI version is never
// tagged on its commit.
//
// Every outcome is logged: created, already present (and where), refused
// with the API's message, or skipped with the reason. The step never fails
// the release: a tag that is not written here is left to the publish, as
// before.
//
//   bun scripts/write-cli-version-tag.ts --repo <owner/name> \
//     --release-ref vX.Y.Z --release-sha <sha>
//
// Exit codes: 0 every outcome, 2 bad arguments.

import { appendFileSync } from "node:fs";

import {
  selectPromotedReleaseBelow,
  STABLE_RELEASE_TAG,
} from "./promoted-release-policy";

const RELEASE_DATES_PATH = "apps/landing/src/data/changelog-release-dates.json";
const CLI_MANIFEST_PATH = "packages/cli/package.json";
const PLAIN_VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u;
const PACKAGE_NAME = /^@[a-z0-9-]+\/[a-z0-9-]+$/u;
const COMMIT_SHA = /^[0-9a-f]{40}$/u;
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;

export type GhResult = { ok: boolean; stdout: string; stderr: string };
export type Gh = (args: readonly string[]) => GhResult;

export type CliTagOutcome =
  | { kind: "skipped"; reason: string }
  | { kind: "created"; tag: string; sha: string }
  | { kind: "present"; tag: string; sha: string; target: string }
  | { kind: "refused"; tag: string; sha: string; message: string };

// gh prints the API's message on its last stderr line.
const lastLine = (text: string) => text.trim().split("\n").at(-1)?.trim() ?? "";

const readJsonAt = (
  gh: Gh,
  repo: string,
  filePath: string,
  ref: string,
): unknown => {
  const result = gh([
    "api",
    "-H",
    "Accept: application/vnd.github.raw+json",
    `repos/${repo}/contents/${filePath}?ref=${ref}`,
  ]);
  if (!result.ok) {
    return undefined;
  }
  try {
    return JSON.parse(result.stdout);
  } catch {
    return undefined;
  }
};

const stringField = (value: unknown, field: string): string | undefined => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const entry: unknown = Reflect.get(value, field);
  return typeof entry === "string" ? entry : undefined;
};

type TagRead =
  | { status: "absent" }
  | { status: "present"; target: string }
  | { status: "unreadable"; message: string };

// The commit a tag names: a lightweight tag points at it, an annotated one
// through its tag object.
const readTag = (gh: Gh, repo: string, tag: string): TagRead => {
  const ref = gh([
    "api",
    `repos/${repo}/git/ref/tags/${tag}`,
    "--jq",
    '.object.type + " " + .object.sha',
  ]);
  if (!ref.ok) {
    return /HTTP 404/u.test(ref.stderr)
      ? { status: "absent" }
      : { status: "unreadable", message: lastLine(ref.stderr) };
  }
  const [type, objectSha] = ref.stdout.trim().split(" ");
  if (type === "commit" && objectSha !== undefined) {
    return { status: "present", target: objectSha };
  }
  const peeled = gh([
    "api",
    `repos/${repo}/git/tags/${objectSha ?? ""}`,
    "--jq",
    ".object.sha",
  ]);
  return peeled.ok
    ? { status: "present", target: peeled.stdout.trim() }
    : { status: "unreadable", message: lastLine(peeled.stderr) };
};

export const writeCliVersionTag = ({
  repo,
  releaseRef,
  releaseSha,
  gh,
}: {
  repo: string;
  releaseRef: string;
  releaseSha: string;
  gh: Gh;
}): CliTagOutcome => {
  if (!STABLE_RELEASE_TAG.test(releaseRef)) {
    return {
      kind: "skipped",
      reason: `${releaseRef} is not a final release`,
    };
  }
  const releaseDates = readJsonAt(gh, repo, RELEASE_DATES_PATH, releaseSha);
  if (releaseDates === undefined) {
    return {
      kind: "skipped",
      reason: `cannot read ${RELEASE_DATES_PATH} at ${releaseSha}`,
    };
  }
  const previous = selectPromotedReleaseBelow(
    releaseDates,
    releaseRef.slice(1),
  );
  if (previous.status !== "resolved") {
    return { kind: "skipped", reason: previous.message };
  }
  const manifest = readJsonAt(gh, repo, CLI_MANIFEST_PATH, releaseSha);
  const name = stringField(manifest, "name");
  const version = stringField(manifest, "version");
  if (
    name === undefined ||
    version === undefined ||
    !PACKAGE_NAME.test(name) ||
    !PLAIN_VERSION.test(version)
  ) {
    return {
      kind: "skipped",
      reason: `${CLI_MANIFEST_PATH} at ${releaseSha} names no stable CLI version`,
    };
  }
  const previousVersion = stringField(
    readJsonAt(gh, repo, CLI_MANIFEST_PATH, previous.ref),
    "version",
  );
  if (previousVersion === undefined) {
    return {
      kind: "skipped",
      reason: `cannot read the CLI version of ${previous.ref}`,
    };
  }
  if (previousVersion === version) {
    return {
      kind: "skipped",
      reason: `${name}@${version} belongs to ${previous.ref}, which carried it`,
    };
  }
  const tag = `${name}@${version}`;
  const existing = readTag(gh, repo, tag);
  if (existing.status === "present") {
    return { kind: "present", tag, sha: releaseSha, target: existing.target };
  }
  if (existing.status === "unreadable") {
    return {
      kind: "refused",
      tag,
      sha: releaseSha,
      message: `reading the tag failed: ${existing.message}`,
    };
  }
  const created = gh([
    "api",
    "--method",
    "POST",
    `repos/${repo}/git/refs`,
    "-f",
    `ref=refs/tags/${tag}`,
    "-f",
    `sha=${releaseSha}`,
  ]);
  return created.ok
    ? { kind: "created", tag, sha: releaseSha }
    : {
        kind: "refused",
        tag,
        sha: releaseSha,
        message: lastLine(created.stderr),
      };
};

export const describeOutcome = (
  outcome: CliTagOutcome,
): { line: string; warning: boolean } => {
  switch (outcome.kind) {
    case "skipped":
      return { line: `skipped: ${outcome.reason}`, warning: false };
    case "created":
      return {
        line: `created ${outcome.tag} at ${outcome.sha}`,
        warning: false,
      };
    case "present":
      return outcome.target === outcome.sha
        ? {
            line: `already present: ${outcome.tag} at ${outcome.sha}`,
            warning: false,
          }
        : {
            line: `already present on another commit: ${outcome.tag} at ${outcome.target}, not ${outcome.sha}; the CLI publish refuses it while the version is unpublished`,
            warning: true,
          };
    case "refused":
      return {
        line: `refused: ${outcome.tag} at ${outcome.sha}: ${outcome.message}; the CLI publish creates the tag`,
        warning: true,
      };
  }
};

const ghCommand: Gh = (args) => {
  const result = Bun.spawnSync(["gh", ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    ok: result.exitCode === 0,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
};

const argument = (args: readonly string[], name: string) => {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
};

if (import.meta.main) {
  const args = process.argv.slice(2);
  const repo = argument(args, "--repo");
  const releaseRef = argument(args, "--release-ref");
  const releaseSha = argument(args, "--release-sha");
  if (
    repo === undefined ||
    releaseRef === undefined ||
    releaseSha === undefined ||
    !REPOSITORY.test(repo) ||
    !COMMIT_SHA.test(releaseSha)
  ) {
    console.error(
      "usage: write-cli-version-tag.ts --repo <owner/name> --release-ref vX.Y.Z --release-sha <40-hex sha>",
    );
    process.exit(2);
  }
  const { line, warning } = describeOutcome(
    writeCliVersionTag({ repo, releaseRef, releaseSha, gh: ghCommand }),
  );
  console.log(
    warning ? `::warning::CLI version tag ${line}` : `CLI version tag ${line}`,
  );
  const summary = process.env["GITHUB_STEP_SUMMARY"];
  if (summary) {
    appendFileSync(summary, `CLI version tag: ${line}\n`);
  }
}
