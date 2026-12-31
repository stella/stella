#!/usr/bin/env bun

// Release step: the CLI's version tags, written once production serves the
// release: the package's own (`@stll/cli@X.Y.Z`) and the one its standalone
// executables are released under (`cli-vX.Y.Z`).
//
// publish-npm.yml publishes the CLI from the release commit, and its release
// workflow creates the package's version tag (`@stll/cli@X.Y.Z`) on that
// commit when none exists. That ref write runs after the release PR has
// landed and has been refused. release.yml's publish-release job runs this
// script right after the production promote, so the tag is already there
// when the publish runs.
//
// A CLI version belongs to the first promoted release that carries it; a
// change to the CLI ships under a new version. A release writes the tag only
// when the newest promoted release below it carried another CLI version.
// Promoted means a published (not draft) GitHub Release, read live: the
// release publication manifest committed with the release is a snapshot from
// the cut, where a release still promoting then is recorded as unpromoted.
// selectPromotedReleaseBelow, the one owner of that ordering, picks the
// reference from the live list. An unpromoted release never reaches this
// step, so its CLI version is never tagged on its commit.
//
// Every outcome is logged: created, already present (and where), refused
// with the HTTP status (the retry owner keeps gh's own messages private),
// not written because a read failed, or skipped with the reason. The step never fails the release: a tag that is not
// written here is left to the publish, as before.
//
//   bun scripts/write-cli-version-tag.ts --repo <owner/name> \
//     --release-ref vX.Y.Z --release-sha <sha>
//
// Exit codes: 0 every outcome, 2 bad arguments.

import { appendFileSync, existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  selectPromotedReleaseBelow,
  STABLE_RELEASE_TAG,
} from "./promoted-release-policy";

const CLI_MANIFEST_PATH = "packages/cli/package.json";
/** The GitHub release of a CLI version's standalone executables. */
export const cliReleaseTag = (version: string) => `cli-v${version}`;
const PLAIN_VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u;
const PACKAGE_NAME = /^@[a-z0-9-]+\/[a-z0-9-]+$/u;
const COMMIT_SHA = /^[0-9a-f]{40}$/u;
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
const HTTP_NOT_FOUND = 404;
// A ref that already exists: another writer created the tag in between.
const HTTP_UNPROCESSABLE = 422;
// Annotated tags can name other tag objects; the publish follows four.
const TAG_PEEL_LIMIT = 4;
const GH_TIMEOUT_MS = 120_000;

/**
 * One GitHub command through the retry owner (scripts/gh-retry.sh), which
 * repeats only safe reads and never forwards gh's own messages: a failure
 * carries the HTTP status, 0 when no response came.
 */
export type GhResult =
  { ok: true; stdout: string } | { ok: false; httpStatus: number };
export type Gh = (args: readonly string[]) => GhResult;

export type CliTagOutcome =
  | { kind: "skipped"; reason: string }
  | { kind: "failed"; reason: string }
  | { kind: "created"; tag: string; sha: string }
  | { kind: "present"; tag: string; sha: string; target: string }
  | { kind: "refused"; tag: string; sha: string; message: string };

const httpFailure = (httpStatus: number) =>
  httpStatus === 0 ? "no response" : `HTTP ${String(httpStatus)}`;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const stringField = (value: unknown, field: string): string | undefined => {
  if (!isRecord(value)) {
    return undefined;
  }
  const entry = value[field];
  return typeof entry === "string" ? entry : undefined;
};

type Read<T> =
  | { status: "found"; value: T }
  | { status: "absent" }
  | { status: "unreadable"; message: string };

const failure = (read: { status: "absent" } | { message: string }) =>
  "message" in read ? read.message : "not found";

const readJson = (gh: Gh, args: readonly string[]): Read<unknown> => {
  const result = gh(args);
  if (!result.ok) {
    return result.httpStatus === HTTP_NOT_FOUND
      ? { status: "absent" }
      : { status: "unreadable", message: httpFailure(result.httpStatus) };
  }
  try {
    return { status: "found", value: JSON.parse(result.stdout) };
  } catch {
    return { status: "unreadable", message: "the answer is not JSON" };
  }
};

const readCliManifest = (gh: Gh, repo: string, ref: string) =>
  readJson(gh, [
    "api",
    "-H",
    "Accept: application/vnd.github.raw+json",
    `repos/${repo}/contents/${CLI_MANIFEST_PATH}?ref=${encodeURIComponent(ref)}`,
  ]);

// The live publication state of every final release, in the publication
// manifest's shape: a published release's publication time, null for a
// draft.
const readLivePromotions = (
  gh: Gh,
  repo: string,
): Read<Record<string, string | null>> => {
  const listing = readJson(gh, [
    "api",
    "--paginate",
    "--slurp",
    `repos/${repo}/releases?per_page=100`,
  ]);
  if (listing.status !== "found") {
    return { status: "unreadable", message: failure(listing) };
  }
  if (!Array.isArray(listing.value)) {
    return { status: "unreadable", message: "the listing is not a list" };
  }
  const promotions = listing.value.flat().flatMap((entry: unknown) => {
    const tag = stringField(entry, "tag_name");
    if (
      !isRecord(entry) ||
      tag === undefined ||
      !STABLE_RELEASE_TAG.test(tag)
    ) {
      return [];
    }
    const publishedAt = stringField(entry, "published_at");
    const promoted = entry["draft"] === false && publishedAt !== undefined;
    return [[tag, promoted ? publishedAt : null] as const];
  });
  return { status: "found", value: Object.fromEntries(promotions) };
};

// The commit a tag names: a lightweight tag points at it, an annotated one
// through its tag objects.
const readTagTarget = (gh: Gh, repo: string, tag: string): Read<string> => {
  const ref = readJson(gh, [
    "api",
    `repos/${repo}/git/ref/tags/${encodeURIComponent(tag)}`,
  ]);
  if (ref.status !== "found") {
    return ref;
  }
  let object = isRecord(ref.value) ? ref.value["object"] : undefined;
  for (let depth = 0; depth <= TAG_PEEL_LIMIT; depth += 1) {
    const type = stringField(object, "type");
    const sha = stringField(object, "sha");
    if (sha === undefined || !COMMIT_SHA.test(sha)) {
      break;
    }
    if (type === "commit") {
      return { status: "found", value: sha };
    }
    if (type !== "tag") {
      break;
    }
    const tagObject = readJson(gh, ["api", `repos/${repo}/git/tags/${sha}`]);
    if (tagObject.status !== "found") {
      return {
        status: "unreadable",
        message: `tag object ${sha}: ${failure(tagObject)}`,
      };
    }
    object = isRecord(tagObject.value) ? tagObject.value["object"] : undefined;
  }
  return { status: "unreadable", message: `${tag} does not name a commit` };
};

const reportExisting = (
  gh: Gh,
  repo: string,
  tag: string,
  sha: string,
): CliTagOutcome => {
  const target = readTagTarget(gh, repo, tag);
  if (target.status !== "found") {
    return {
      kind: "failed",
      reason: `reading ${tag} failed: ${failure(target)}`,
    };
  }
  return { kind: "present", tag, sha, target: target.value };
};

type CliVersion =
  | { status: "read"; name: string; version: string; previousRef: string }
  | { status: "done"; outcome: CliTagOutcome };

// The CLI version this release carries, when the newest promoted release
// below carried another one.
const readIntroducedVersion = (
  gh: Gh,
  repo: string,
  releaseRef: string,
  releaseSha: string,
): CliVersion => {
  const manifest = readCliManifest(gh, repo, releaseSha);
  if (manifest.status === "unreadable") {
    const reason = `reading ${CLI_MANIFEST_PATH} at ${releaseSha} failed: ${manifest.message}`;
    return { status: "done", outcome: { kind: "failed", reason } };
  }
  const found = manifest.status === "found" ? manifest.value : undefined;
  const name = stringField(found, "name");
  const version = stringField(found, "version");
  if (
    name === undefined ||
    version === undefined ||
    !PACKAGE_NAME.test(name) ||
    !PLAIN_VERSION.test(version)
  ) {
    const reason = `${CLI_MANIFEST_PATH} at ${releaseSha} names no stable CLI version`;
    return { status: "done", outcome: { kind: "skipped", reason } };
  }
  const promotions = readLivePromotions(gh, repo);
  if (promotions.status !== "found") {
    const reason = `reading the GitHub Releases failed: ${failure(promotions)}`;
    return { status: "done", outcome: { kind: "failed", reason } };
  }
  const previous = selectPromotedReleaseBelow(
    promotions.value,
    releaseRef.slice(1),
  );
  if (previous.status !== "resolved") {
    return {
      status: "done",
      outcome: { kind: "skipped", reason: previous.message },
    };
  }
  const previousManifest = readCliManifest(
    gh,
    repo,
    `refs/tags/${previous.ref}`,
  );
  if (previousManifest.status === "unreadable") {
    const reason = `reading ${CLI_MANIFEST_PATH} at ${previous.ref} failed: ${previousManifest.message}`;
    return { status: "done", outcome: { kind: "failed", reason } };
  }
  const previousVersion = stringField(
    previousManifest.status === "found" ? previousManifest.value : undefined,
    "version",
  );
  if (previousVersion === version) {
    const reason = `${name}@${version} belongs to ${previous.ref}, which carried it`;
    return { status: "done", outcome: { kind: "skipped", reason } };
  }
  return { status: "read", name, version, previousRef: previous.ref };
};

type WriteTagOptions = { repo: string; tag: string; sha: string; gh: Gh };

const writeTag = ({ repo, tag, sha, gh }: WriteTagOptions): CliTagOutcome => {
  const existing = readTagTarget(gh, repo, tag);
  if (existing.status === "found") {
    return { kind: "present", tag, sha, target: existing.value };
  }
  if (existing.status === "unreadable") {
    return {
      kind: "failed",
      reason: `reading ${tag} failed: ${existing.message}`,
    };
  }
  // A write: the retry owner sends it once.
  const created = gh([
    "api",
    "--method",
    "POST",
    `repos/${repo}/git/refs`,
    "-f",
    `ref=refs/tags/${tag}`,
    "-f",
    `sha=${sha}`,
  ]);
  if (created.ok) {
    return { kind: "created", tag, sha };
  }
  // Another writer created it in between: report where it points.
  if (created.httpStatus === HTTP_UNPROCESSABLE) {
    return reportExisting(gh, repo, tag, sha);
  }
  return {
    kind: "refused",
    tag,
    sha,
    message: httpFailure(created.httpStatus),
  };
};

export const writeCliVersionTags = ({
  repo,
  releaseRef,
  releaseSha,
  gh,
}: {
  repo: string;
  releaseRef: string;
  releaseSha: string;
  gh: Gh;
}): readonly CliTagOutcome[] => {
  if (!STABLE_RELEASE_TAG.test(releaseRef)) {
    return [
      { kind: "skipped", reason: `${releaseRef} is not a final release` },
    ];
  }
  const cli = readIntroducedVersion(gh, repo, releaseRef, releaseSha);
  if (cli.status === "done") {
    return [cli.outcome];
  }
  return [`${cli.name}@${cli.version}`, cliReleaseTag(cli.version)].map((tag) =>
    writeTag({ repo, tag, sha: releaseSha, gh }),
  );
};

export const describeOutcome = (
  outcome: CliTagOutcome,
): { line: string; warning: boolean } => {
  // The step runs without installed dependencies, so the outcomes narrow by
  // hand; the last one is what the type leaves.
  if (outcome.kind === "skipped") {
    return { line: `skipped: ${outcome.reason}`, warning: false };
  }
  if (outcome.kind === "failed") {
    return {
      line: `not written: ${outcome.reason}; the CLI publish creates the tag`,
      warning: true,
    };
  }
  if (outcome.kind === "created") {
    return {
      line: `created ${outcome.tag} at ${outcome.sha}`,
      warning: false,
    };
  }
  if (outcome.kind === "present") {
    return outcome.target === outcome.sha
      ? {
          line: `already present: ${outcome.tag} at ${outcome.sha}`,
          warning: false,
        }
      : {
          line: `already present on another commit: ${outcome.tag} at ${outcome.target}, not ${outcome.sha}; the CLI publish refuses it while the version is unpublished`,
          warning: true,
        };
  }
  return {
    line: `refused: ${outcome.tag} at ${outcome.sha}: ${outcome.message}; the CLI publish creates the tag`,
    warning: true,
  };
};

const ghCommand = (): Gh => {
  const retryScript =
    process.env["GH_RETRY_SCRIPT"] ?? path.join(import.meta.dir, "gh-retry.sh");
  const statusDirectory = mkdtempSync(path.join(tmpdir(), "cli-version-tag-"));
  let calls = 0;
  return (args) => {
    calls += 1;
    const statusFile = path.join(statusDirectory, `status-${String(calls)}`);
    const result = Bun.spawnSync(["bash", retryScript, ...args], {
      stdout: "pipe",
      stderr: "inherit",
      timeout: GH_TIMEOUT_MS,
      env: { ...process.env, GH_RETRY_STATUS_FILE: statusFile },
    });
    if (result.exitCode === 0) {
      return { ok: true, stdout: result.stdout.toString() };
    }
    // "<HTTP status> <Retry-After>", written by the retry owner on failure.
    const recorded = existsSync(statusFile)
      ? Number.parseInt(readFileSync(statusFile, "utf-8"), 10)
      : 0;
    return { ok: false, httpStatus: Number.isNaN(recorded) ? 0 : recorded };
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
  const summary = process.env["GITHUB_STEP_SUMMARY"];
  const outcomes = writeCliVersionTags({
    repo,
    releaseRef,
    releaseSha,
    gh: ghCommand(),
  });
  for (const outcome of outcomes) {
    const { line, warning } = describeOutcome(outcome);
    console.log(
      warning
        ? `::warning::CLI version tag ${line}`
        : `CLI version tag ${line}`,
    );
    if (summary) {
      appendFileSync(summary, `CLI version tag: ${line}\n`);
    }
  }
}
