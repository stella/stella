#!/usr/bin/env bun
/**
 * Picks the armed pull requests whose added migrations now sort at or before
 * main's newest one. A merge group judges every such stamp stale, so each of
 * them would leave the queue on its first try; the migration-restamp-armed
 * workflow dispatches the migration-restamp regeneration for each one instead,
 * and the autofix push keeps the arm.
 *
 * Only `migration-stamp-order.ts` is imported, so the workflow runs this with
 * `bun --no-install` on a sparse checkout of main.
 */
import { findMigrationTimestampViolations } from "./migration-stamp-order";

export type RestampCandidate = {
  number: number;
  isDraft: boolean;
  isCrossRepository: boolean;
  headRefName: string;
  headRefOid: string;
  /** Auto-merge is enabled and the pull request waits for its checks. */
  armed: boolean;
  /** The pull request is in the merge queue. */
  queued: boolean;
};

export type RestampSkipReason =
  | "draft"
  | "fork"
  | "unsafe-branch"
  | "release-branch"
  | "queued"
  | "unarmed"
  | "already-dispatched"
  | "head-unavailable"
  | "no-stale-migration";

export type RestampDecision =
  | {
      type: "restamp";
      number: number;
      headRefName: string;
      headRefOid: string;
      stale: readonly string[];
    }
  | { type: "skip"; number: number; reason: RestampSkipReason };

// Tagged without a dependency, like the regeneration controls, so the
// workflow needs no install.
export class MigrationRestampTargetsError extends Error {
  override name = "MigrationRestampTargetsError";
  readonly _tag = "MigrationRestampTargetsError";
}

const MIGRATIONS = "apps/api/drizzle/";
const SAFE_BRANCH = /^[A-Za-z0-9._/-]+$/u;
const COMMIT = /^[0-9a-f]{40}$/u;

const git = (cwd: string, args: readonly string[]) => {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
  );
  const result = Bun.spawnSync(["git", "-C", cwd, ...args], {
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) {
    throw new MigrationRestampTargetsError(
      `git ${args.join(" ")} failed (${String(result.exitCode)}): ${result.stderr.toString()}`,
    );
  }
  return result.stdout.toString();
};

/** The migration directories a commit holds, read from its tree alone. */
export const migrationDirectoriesAt = ({
  cwd,
  ref,
}: {
  cwd: string;
  ref: string;
}) =>
  git(cwd, ["ls-tree", "--name-only", "-z", ref, "--", MIGRATIONS])
    .split("\0")
    .filter(Boolean);

/**
 * Whether a pull request can take an automatic re-stamp, judged from its
 * metadata before any of its commits is read. A queued pull request is left
 * alone: a push removes it from the queue, and its merge group already judged
 * it against main and every entry ahead, so no later main push makes it stale.
 */
const metadataSkip = ({
  pull,
  dispatchedHeads,
}: {
  pull: RestampCandidate;
  dispatchedHeads: ReadonlySet<string>;
}): RestampSkipReason | undefined => {
  if (pull.isDraft) {
    return "draft";
  }
  if (pull.isCrossRepository) {
    return "fork";
  }
  if (
    !SAFE_BRANCH.test(pull.headRefName) ||
    pull.headRefName.includes("..") ||
    pull.headRefName.startsWith("-") ||
    pull.headRefName === "main" ||
    !COMMIT.test(pull.headRefOid)
  ) {
    return "unsafe-branch";
  }
  if (pull.headRefName.startsWith("release/v")) {
    return "release-branch";
  }
  if (pull.queued) {
    return "queued";
  }
  if (!pull.armed) {
    return "unarmed";
  }
  // One dispatch per head: a re-stamp that ran moves the head, and one that
  // was refused is not retried on every main push.
  if (dispatchedHeads.has(pull.headRefOid)) {
    return "already-dispatched";
  }
  return undefined;
};

/** The pull requests that pass every metadata check, whose heads are read. */
export const headsToRead = ({
  pulls,
  dispatchedHeads,
}: {
  pulls: readonly RestampCandidate[];
  dispatchedHeads: ReadonlySet<string>;
}) =>
  pulls.filter((pull) => metadataSkip({ pull, dispatchedHeads }) === undefined);

/**
 * Decides each pull request. A migration the head holds and the base does
 * not is one the pull request adds; it is stale when its stamp is at or
 * before the base's newest, the rule a merge group applies.
 */
export const restampDecisions = ({
  cwd,
  baseRef,
  pulls,
  dispatchedHeads,
  unavailableHeads = new Set(),
}: {
  cwd: string;
  baseRef: string;
  pulls: readonly RestampCandidate[];
  dispatchedHeads: ReadonlySet<string>;
  /** Heads the fetch could not bring; the next run tries them again. */
  unavailableHeads?: ReadonlySet<string>;
}): RestampDecision[] => {
  const baseDirectories = migrationDirectoriesAt({ cwd, ref: baseRef });
  const base = new Set(baseDirectories);
  return pulls.map((pull) => {
    const reason = metadataSkip({ pull, dispatchedHeads });
    if (reason !== undefined) {
      return { type: "skip", number: pull.number, reason };
    }
    if (unavailableHeads.has(pull.headRefOid)) {
      return { type: "skip", number: pull.number, reason: "head-unavailable" };
    }
    const stale = findMigrationTimestampViolations({
      addedDirectories: migrationDirectoriesAt({
        cwd,
        ref: pull.headRefOid,
      }).filter((directory) => !base.has(directory)),
      baseDirectories,
    }).map(({ directory }) => directory);
    return stale.length === 0
      ? { type: "skip", number: pull.number, reason: "no-stale-migration" }
      : {
          type: "restamp",
          number: pull.number,
          headRefName: pull.headRefName,
          headRefOid: pull.headRefOid,
          stale,
        };
  });
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const parseCandidates = (value: unknown): RestampCandidate[] => {
  if (!Array.isArray(value)) {
    throw new MigrationRestampTargetsError("Expected a list of pull requests");
  }
  return value.map((entry: unknown) => {
    if (
      !isRecord(entry) ||
      typeof entry["number"] !== "number" ||
      typeof entry["isDraft"] !== "boolean" ||
      typeof entry["isCrossRepository"] !== "boolean" ||
      typeof entry["headRefName"] !== "string" ||
      typeof entry["headRefOid"] !== "string" ||
      typeof entry["armed"] !== "boolean" ||
      typeof entry["queued"] !== "boolean"
    ) {
      throw new MigrationRestampTargetsError(
        `Malformed pull request: ${JSON.stringify(entry)}`,
      );
    }
    return {
      number: entry["number"],
      isDraft: entry["isDraft"],
      isCrossRepository: entry["isCrossRepository"],
      headRefName: entry["headRefName"],
      headRefOid: entry["headRefOid"],
      armed: entry["armed"],
      queued: entry["queued"],
    };
  });
};

const parseHeads = (value: unknown) => {
  if (
    !Array.isArray(value) ||
    !value.every((entry) => typeof entry === "string")
  ) {
    throw new MigrationRestampTargetsError(
      "Expected a list of dispatched head commits",
    );
  }
  return new Set<string>(value);
};

if (import.meta.main) {
  const [pullsFile, headsFile] = Bun.argv.slice(2);
  if (pullsFile === undefined || headsFile === undefined) {
    console.error(
      "Usage: bun scripts/migration-restamp-targets.ts <pulls.json> <dispatched-heads.json>",
    );
    process.exit(2);
  }
  const pulls = parseCandidates(await Bun.file(pullsFile).json());
  const dispatchedHeads = parseHeads(await Bun.file(headsFile).json());
  // Trees only: the decision reads directory names, never file contents.
  // One head at a time, so a head that cannot be fetched skips only itself.
  const unavailableHeads = new Set<string>();
  for (const { headRefOid } of headsToRead({ pulls, dispatchedHeads })) {
    try {
      git(process.cwd(), [
        "fetch",
        "--no-tags",
        "--depth=1",
        "--filter=blob:none",
        "origin",
        headRefOid,
      ]);
    } catch (error) {
      console.error(String(error));
      unavailableHeads.add(headRefOid);
    }
  }
  console.log(
    JSON.stringify(
      restampDecisions({
        cwd: process.cwd(),
        baseRef: "HEAD",
        pulls,
        dispatchedHeads,
        unavailableHeads,
      }),
    ),
  );
}
