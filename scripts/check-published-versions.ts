#!/usr/bin/env bun
import { fileURLToPath } from "node:url";

import { parseChangesetEntry } from "./changeset-entry";
import {
  checkPromotedRegistry,
  checkRegistry,
  DAY_SECONDS,
  type FirstPublishResult,
  readPackageManifest,
  type RegistryFetch,
  type RegistryResult,
  versionBumpTime,
} from "./check-npm-publish-lag";
import {
  CLI_MANIFEST,
  git,
  type GitRunner,
  readPromotedCliTarget,
  unreadableMessage,
} from "./promoted-cli-target";
import { STABLE_RELEASE_TAG } from "./promoted-release-policy";
import {
  ALL_PACKAGE_ORDER,
  MOVED_PACKAGE_REPOSITORIES,
} from "./publish-packages";

// Packages are enrolled at this version and keep it on main until the release
// that carries their first publish bumps it.
const ENROLLMENT_VERSION = "0.0.0";
const CHANGESET_DIRECTORY = ".changeset/";
const CHANGESET_README = `${CHANGESET_DIRECTORY}README.md`;

const manifestPath = (directory: string) =>
  `packages/${directory}/package.json`;

/** How far back a version bump still explains a mismatch. */
const bumpWindow = (now: number) => `@${String(now - DAY_SECONDS)}`;

type FirstPublish =
  | { status: "read"; result: FirstPublishResult; changeset?: string }
  | { status: "unreadable"; message: string };

// The pending changesets on `ref` are the next release's manifest: a package
// they name is published by that release, so its absence from npm is expected.
const readFirstPublish = ({
  gitRunner,
  ref,
  name,
}: {
  gitRunner: GitRunner;
  ref: string;
  name: string;
}): FirstPublish => {
  const listing = gitRunner([
    "ls-tree",
    "--name-only",
    ref,
    "--",
    CHANGESET_DIRECTORY,
  ]);
  if (listing.exitCode !== 0) {
    return {
      status: "unreadable",
      message: unreadableMessage(`${ref}:${CHANGESET_DIRECTORY}`, listing),
    };
  }
  for (const file of listing.stdout.split("\n")) {
    if (!file.endsWith(".md") || file === CHANGESET_README) {
      continue;
    }
    const entry = gitRunner(["show", `${ref}:${file}`]);
    if (entry.exitCode !== 0) {
      return {
        status: "unreadable",
        message: unreadableMessage(`${ref}:${file}`, entry),
      };
    }
    if (parseChangesetEntry(entry.stdout).packages.includes(name)) {
      return {
        status: "read",
        result: { status: "skipped", reason: "pending_first_publish" },
        changeset: file,
      };
    }
  }
  return {
    status: "read",
    result: { status: "failed", reason: "first_publish_unplanned" },
  };
};

type VersionBump =
  | { status: "read"; bumpedAt: number | undefined }
  | { status: "unreadable"; message: string };

/**
 * When `path`'s version last changed within the publication window, or
 * undefined when it did not: the history was read and holds no bump. One that
 * could not be read, or that a shallow clone cuts off, is reported instead.
 */
const readVersionBump = ({
  gitRunner,
  ref,
  path,
  now,
}: {
  gitRunner: GitRunner;
  ref: string;
  path: string;
  now: number;
}): VersionBump => {
  const subject = `the history of ${path} at ${ref}`;
  const shallow = gitRunner(["rev-parse", "--is-shallow-repository"]);
  if (shallow.exitCode !== 0) {
    return {
      status: "unreadable",
      message: unreadableMessage(subject, shallow),
    };
  }
  if (shallow.stdout.trim() !== "false") {
    return {
      status: "unreadable",
      message: `cannot read ${subject}: this shallow clone cuts it off; run \`git fetch --unshallow\`, then check again`,
    };
  }
  const history = gitRunner([
    "log",
    ref,
    `--since=${bumpWindow(now)}`,
    "--format=journey-commit %ct",
    "-p",
    "-G",
    '"version"[[:space:]]*:',
    "--",
    path,
  ]);
  return history.exitCode === 0
    ? { status: "read", bumpedAt: versionBumpTime(history.stdout) }
    : { status: "unreadable", message: unreadableMessage(subject, history) };
};

type PublishedVersionsOptions = {
  ref: string;
  registry: string;
  timeoutMs: number;
  now: number;
  directories?: readonly (typeof ALL_PACKAGE_ORDER)[number][];
  gitRunner?: GitRunner;
  promotionFetch?: RegistryFetch;
  githubToken?: string | undefined;
  registryFetch?: RegistryFetch;
  log?: (line: string) => void;
};

export const checkPublishedVersions = async ({
  ref,
  registry,
  timeoutMs,
  now,
  directories = ALL_PACKAGE_ORDER,
  gitRunner = git,
  promotionFetch = fetch,
  githubToken,
  registryFetch = fetch,
  log = console.log,
}: PublishedVersionsOptions): Promise<boolean> => {
  let failed = false;
  for (let offset = 0; offset < directories.length; offset += 4) {
    const results = await Promise.all(
      directories.slice(offset, offset + 4).map(async (directory) => {
        let result: RegistryResult = {
          status: "failed",
          reason: "contract_error",
        };
        try {
          const path = manifestPath(directory);
          const contents = gitRunner(["show", `${ref}:${path}`]);
          if (contents.exitCode !== 0) {
            log(
              `journey-detail registry-@stll/${directory} ${unreadableMessage(`${ref}:${path}`, contents)}`,
            );
          }
          const manifest = readPackageManifest({
            directory,
            text: contents.exitCode === 0 ? contents.stdout : undefined,
            policy: "journey",
          });
          if (manifest === undefined) {
            log(
              `journey registry-@stll/${directory} ${result.status} ${result.reason}`,
            );
            return result;
          }
          const options = {
            name: manifest.name,
            now,
            registry,
            timeoutMs,
            fetchImpl: registryFetch,
          };
          if (directory === "cli") {
            const promotion = await readPromotedCliTarget({
              now,
              timeoutMs,
              gitRunner,
              promotionFetch,
              githubToken,
            });
            if (promotion.status === "failed") {
              result = { status: "failed", reason: promotion.reason };
              log(`journey-detail registry-@stll/cli ${promotion.message}`);
            } else {
              result = await checkPromotedRegistry({
                ...options,
                mainVersion: manifest.version,
                promotion: {
                  version: promotion.version,
                  promotedAt: promotion.promotedAt,
                },
              });
              log(
                `journey-detail registry-@stll/cli target ${promotion.version} from ${promotion.ref}; publication deadline ${promotion.deadline}; publish using publish-npm.yml`,
              );
            }
          } else if (manifest.version === ENROLLMENT_VERSION) {
            const firstPublish = readFirstPublish({
              gitRunner,
              ref,
              name: manifest.name,
            });
            if (firstPublish.status === "unreadable") {
              log(
                `journey-detail registry-@stll/${directory} ${firstPublish.message}`,
              );
            } else {
              result = firstPublish.result;
              log(
                firstPublish.changeset === undefined
                  ? `journey-detail registry-@stll/${directory} is enrolled at ${ENROLLMENT_VERSION} with no pending changeset; add one so the next release publishes it`
                  : `journey-detail registry-@stll/${directory} first publish expected in the release that consumes ${firstPublish.changeset}`,
              );
            }
          } else {
            const bump = readVersionBump({ gitRunner, ref, path, now });
            if (bump.status === "unreadable") {
              log(`journey-detail registry-@stll/${directory} ${bump.message}`);
            } else {
              result = await checkRegistry({
                ...options,
                version: manifest.version,
                movedRepository: MOVED_PACKAGE_REPOSITORIES[directory],
                bumpedAt: bump.bumpedAt,
              });
            }
          }
        } catch {
          // The command boundary reports malformed contracts without their contents.
          result = { status: "failed", reason: "contract_error" };
        }
        log(
          `journey registry-@stll/${directory} ${result.status} ${result.reason}`,
        );
        return result;
      }),
    );
    if (results.some((result) => result.status === "failed")) {
      failed = true;
    }
  }
  return failed;
};

const PREFETCH_SCRIPT = fileURLToPath(
  new URL("prefetch-comparison-objects.sh", import.meta.url),
);

type PrefetchOptions = { ref: string; now: number };

/**
 * Makes every object the checks above read local, in two bounded fetches: the
 * CLI manifest of each stable release, and on `ref` every manifest with its
 * changes in the publication window and the pending changesets. A check that
 * runs later looks at a later window, which this one covers. A clone with
 * every object fetches nothing. Run it through scripts/retry.sh.
 */
const prefetchPublishedVersions = ({ ref, now }: PrefetchOptions): boolean => {
  const tags = git(["tag", "--list"]);
  if (tags.exitCode !== 0) {
    console.error(unreadableMessage("the release tags", tags));
    return false;
  }
  const releases = tags.stdout
    .split("\n")
    .filter((tag) => STABLE_RELEASE_TAG.test(tag));
  return [
    [...releases, "--", CLI_MANIFEST],
    [
      `--history=${bumpWindow(now)}`,
      ref,
      "--",
      CHANGESET_DIRECTORY,
      ...ALL_PACKAGE_ORDER.map(manifestPath),
    ],
  ].every(
    (args) =>
      Bun.spawnSync(["bash", PREFETCH_SCRIPT, ...args], {
        stdout: "inherit",
        stderr: "inherit",
      }).exitCode === 0,
  );
};

if (import.meta.main) {
  const ref = process.env["JOURNEY_MAIN_REF"] ?? "origin/main";
  const now = Math.floor(Date.now() / 1000);
  if (Bun.argv.at(2) === "--prefetch") {
    process.exitCode = prefetchPublishedVersions({ ref, now }) ? 0 : 1;
  } else {
    const failed = await checkPublishedVersions({
      ref,
      registry:
        process.env["JOURNEY_NPM_REGISTRY_URL"] ?? "https://registry.npmjs.org",
      timeoutMs: Number(process.env["JOURNEY_REGISTRY_TIMEOUT_MS"] ?? "10000"),
      now,
      githubToken: process.env["GITHUB_TOKEN"],
    });
    process.exitCode = failed ? 1 : 0;
  }
}
