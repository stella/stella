#!/usr/bin/env bun
/**
 * Moves the pinned upstream inputs behind generated tables forward, for
 * `.github/workflows/refresh-upstream-pins.yml`:
 *
 * - holidays: the PyPI `holidays` version `export-holidays.py` installs.
 * - Snowball: the release tag, and its commit, the stemmers are compiled from.
 * - courts-db and reporters-db: the commit each US table is derived from.
 *
 * Each pin moves to the newest upstream version published at least
 * `QUARANTINE_DAYS` before the run, by timestamps the registry or GitHub
 * records rather than ones a committer writes: the newest PyPI release whose
 * every file is that old; the newest Snowball tag that is that old and whose
 * commit was on the default branch at the cutoff; and, for the two databases,
 * the default branch as GitHub's push record shows it at the cutoff. A pin
 * in `PIN_HOLDS` is not resolved at all: it moves only in a change of its
 * own, and the refresh body names it with the reason. A pin
 * never moves backwards and always records a full commit SHA, never a
 * branch. Any upstream error, a moved tag or a pinned commit that left the
 * default branch fails the whole resolution, so no pin moves on partial
 * information.
 *
 * Subcommands:
 *   resolve [--now <ISO instant>]
 *       print the plan as JSON: every pin that moves, from what to what
 *   apply --plan <file>
 *       rewrite the pin constants the plan moves; nothing is written unless
 *       every edit applies
 *   regenerate --plan <file> --out <dir>
 *       run each moved pin's generator with --write and the tests of the
 *       package it feeds, recording failures instead of stopping, then copy
 *       the regenerated files and `failures.json` into <dir>
 *   adopt --plan <file> --from <dir>
 *       copy the regenerated files of moved pins from <dir> into the
 *       checkout, then refuse any change outside the files the plan owns
 *   body --plan <file> --failures <file>
 *       print the pull request body
 *
 * Node builtins and the SHA-256 owner's source only, so `resolve` runs before
 * any install.
 */
import {
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

// A relative import: `resolve` runs before any install.
import { sha256Hex } from "../packages/sha256/src/bun";

export const QUARANTINE_DAYS = 5;
const DAY_MS = 86_400_000;
const REQUEST_TIMEOUT_MS = 30_000;
/** Pages of 100 refs or commits a resolution may read before it gives up. */
const MAX_PAGES = 10;

const REPO_ROOT = path.join(import.meta.dir, "..");
export const FAILURES_FILE = "failures.json";
/**
 * The body line of a refresh whose generators and package tests all passed.
 * Bot Refresh Auto Merge arms only a pull request whose body carries it, so a
 * failed refresh is never merged even if marking it a draft did not happen.
 */
export const REFRESH_PASSED =
  "Every moved generator and the tests of each package it feeds passed in the refresh run.";

class PinRefreshError extends Error {
  override name = "PinRefreshError";
  readonly _tag = "PinRefreshError";
}

const fail = (message: string): never => {
  throw new PinRefreshError(message);
};

export const PIN_IDS = [
  "holidays",
  "snowball",
  "courts-db",
  "reporters-db",
] as const;
export type PinId = (typeof PIN_IDS)[number];

/**
 * Pins whose generator compiles upstream code into modules the API imports.
 * Bot Refresh Auto Merge never arms a refresh that changes their files: it
 * waits for a review.
 */
export const REVIEWED_PINS = ["snowball"] as const satisfies readonly PinId[];
const REVIEWED: ReadonlySet<PinId> = new Set(REVIEWED_PINS);
export const REVIEW_REQUIRED =
  "This refresh moves a pin whose generated files are code compiled from upstream sources, so it merges only after a review.";

/** Pins the refresh leaves where they are, each with the reason. */
export type PinHolds = Readonly<Partial<Record<PinId, string>>>;

/**
 * A held pin is never resolved, so a refresh of the data pins never carries
 * it. Lifting a hold is a change of its own, made with what the reason asks.
 */
export const PIN_HOLDS: PinHolds = {
  snowball:
    "A stemmer release changes how search text is indexed, so it moves only in a change of its own, together with a full search reindex.",
};

const SHA = /^[0-9a-f]{40}$/u;
const DIGEST = /^[0-9a-f]{64}$/u;
/** Final releases only: no pre-release, dev or post segments. */
const PYPI_VERSION = /^\d+(?:\.\d+){0,3}$/u;
const SNOWBALL_TAG = /^v\d+\.\d+\.\d+$/u;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const matching = (value: unknown, pattern: RegExp, what: string): string =>
  typeof value === "string" && pattern.test(value)
    ? value
    : fail(`${what} is not a valid value: ${JSON.stringify(value)}`);

const instantMs = (value: unknown, what: string): number => {
  const ms = Date.parse(matching(value, INSTANT, what));
  return Number.isFinite(ms) ? ms : fail(`${what} is not a valid instant`);
};

/** Numeric dotted-version order; a leading `v` is ignored. */
export const compareVersions = (left: string, right: string): number => {
  const parts = (version: string) =>
    version.replace(/^v/u, "").split(".").map(Number);
  const [a, b] = [parts(left), parts(right)];
  for (let at = 0; at < Math.max(a.length, b.length); at += 1) {
    const difference = (a[at] ?? 0) - (b[at] ?? 0);
    if (difference !== 0) {
      return Math.sign(difference);
    }
  }
  return 0;
};

// ---------------------------------------------------------------------------
// Pin constants in the repository

/** One pinned value in a source file; `pattern` has exactly three groups. */
type Slot = {
  readonly file: string;
  readonly pattern: RegExp;
  readonly value: RegExp;
};

const COURTS_DB_BLOCK =
  'const COURTS_DB = \\{\\n  repository: "https://github\\.com/freelawproject/courts-db",\\n';

export const SLOTS = {
  holidaysVersion: {
    file: "packages/deadlines/scripts/export-holidays.py",
    pattern: /^(# dependencies = \["holidays==)([^"]*)("\])$/mu,
    value: PYPI_VERSION,
  },
  snowballRelease: {
    file: "packages/legal-morphology/src/snowball/base-stemmer.ts",
    pattern: /^(export const SNOWBALL_RELEASE = ")([^"]*)(";)$/mu,
    value: SNOWBALL_TAG,
  },
  snowballCommit: {
    file: "scripts/generate-snowball-stemmers.ts",
    pattern: /^(const SNOWBALL_COMMIT = ")([^"]*)(";)$/mu,
    value: SHA,
  },
  courtsDbCommit: {
    file: "scripts/generate-us-courts.ts",
    pattern: new RegExp(`(${COURTS_DB_BLOCK}  commit: ")([^"]*)(",)`, "u"),
    value: SHA,
  },
  courtsDbDigest: {
    file: "scripts/generate-us-courts.ts",
    pattern: new RegExp(
      `(${COURTS_DB_BLOCK}  commit: "[0-9a-f]{40}",\\n  file: "courts_db/data/courts\\.json",\\n  sha256: ")([^"]*)(",)`,
      "u",
    ),
    value: DIGEST,
  },
  reportersDbCommit: {
    file: "scripts/generate-us-reporters.ts",
    pattern: /^(const UPSTREAM_COMMIT = ")([^"]*)(";)$/mu,
    value: SHA,
  },
} as const satisfies Record<string, Slot>;

export const PIN_SOURCE_FILES: Readonly<Record<PinId, readonly string[]>> = {
  holidays: [SLOTS.holidaysVersion.file],
  snowball: [SLOTS.snowballRelease.file, SLOTS.snowballCommit.file],
  "courts-db": [SLOTS.courtsDbCommit.file],
  "reporters-db": [SLOTS.reportersDbCommit.file],
};

/** Files each pin's generator writes; nothing else may change with it. */
export const GENERATED_FILES: Readonly<Record<PinId, readonly RegExp[]>> = {
  holidays: [
    /^packages\/deadlines\/data\/holidays\/(?:holidays\.tsv|provenance\.json)$/u,
    /^packages\/deadlines\/src\/holidays\.generated\.ts$/u,
  ],
  snowball: [
    /^packages\/legal-morphology\/src\/snowball\/[a-z]+\.gen\.ts$/u,
    /^packages\/legal-morphology\/src\/snowball\/[A-Za-z0-9_-]+\.LICENSE$/u,
    /^packages\/legal-morphology\/src\/snowball\/__fixtures__\/[a-z]+\.conformance\.txt$/u,
  ],
  "courts-db": [
    /^packages\/api-contract\/data\/us-courts\/(?:courts-db-locations\.tsv|courts-db\.LICENSE|provenance\.json)$/u,
    /^packages\/api-contract\/src\/us-(?:courts|abbreviated-courts)\.generated\.ts$/u,
  ],
  "reporters-db": [
    /^packages\/api-contract\/src\/(?:us-reporter-editions\.generated\.ts|us-reporters\.LICENSE)$/u,
  ],
};

const occurrences = (text: string, pattern: RegExp): number =>
  [...text.matchAll(new RegExp(pattern.source, `${pattern.flags}g`))].length;

export const readSlot = (text: string, slot: Slot): string => {
  const count = occurrences(text, slot.pattern);
  if (count !== 1) {
    return fail(`${slot.file}: expected one pin, found ${String(count)}`);
  }
  return matching(slot.pattern.exec(text)?.[2], slot.value, `${slot.file} pin`);
};

export const writeSlot = (text: string, slot: Slot, value: string): string => {
  readSlot(text, slot);
  matching(value, slot.value, `new ${slot.file} pin`);
  return text.replace(
    slot.pattern,
    (_match, before: string, _old: string, after: string) =>
      `${before}${value}${after}`,
  );
};

export type SnowballRef = { readonly release: string; readonly commit: string };

export type CurrentPins = {
  readonly holidays: string;
  readonly snowball: SnowballRef;
  readonly courtsDb: { readonly commit: string; readonly digest: string };
  readonly reportersDb: string;
};

export type SourceTexts = ReadonlyMap<string, string>;

const textOf = (texts: SourceTexts, file: string): string =>
  texts.get(file) ?? fail(`${file} was not read`);

export const readCurrentPins = (texts: SourceTexts): CurrentPins => {
  const read = (slot: Slot) => readSlot(textOf(texts, slot.file), slot);
  return {
    holidays: read(SLOTS.holidaysVersion),
    snowball: {
      release: read(SLOTS.snowballRelease),
      commit: read(SLOTS.snowballCommit),
    },
    courtsDb: {
      commit: read(SLOTS.courtsDbCommit),
      digest: read(SLOTS.courtsDbDigest),
    },
    reportersDb: read(SLOTS.reportersDbCommit),
  };
};

export const readSourceTexts = async (
  root = REPO_ROOT,
): Promise<SourceTexts> => {
  const files = [...new Set(Object.values(SLOTS).map((slot) => slot.file))];
  return new Map(
    await Promise.all(
      files.map(
        async (file) =>
          [file, await readFile(path.join(root, file), "utf-8")] as const,
      ),
    ),
  );
};

// ---------------------------------------------------------------------------
// The plan

export type Bump =
  | {
      readonly pin: "holidays";
      readonly from: string;
      readonly to: string;
      readonly publishedAt: string;
    }
  | {
      readonly pin: "snowball";
      readonly from: SnowballRef;
      readonly to: SnowballRef;
      readonly publishedAt: string;
    }
  | {
      readonly pin: "courts-db";
      readonly from: string;
      readonly to: string;
      readonly publishedAt: string;
      /** SHA-256 of `courts_db/data/courts.json` at `to`. */
      readonly courtsJsonSha256: string;
    }
  | {
      readonly pin: "reporters-db";
      readonly from: string;
      readonly to: string;
      readonly publishedAt: string;
    };

export type Plan = { readonly cutoff: string; readonly bumps: readonly Bump[] };

const snowballRef = (value: unknown, what: string): SnowballRef =>
  isRecord(value)
    ? {
        release: matching(value["release"], SNOWBALL_TAG, `${what} release`),
        commit: matching(value["commit"], SHA, `${what} commit`),
      }
    : fail(`${what} is not a Snowball reference`);

const parseBump = (value: unknown): Bump => {
  if (!isRecord(value)) {
    return fail("a plan entry is not an object");
  }
  const publishedAt = matching(value["publishedAt"], INSTANT, "publishedAt");
  switch (value["pin"]) {
    case "holidays": {
      return {
        pin: "holidays",
        from: matching(value["from"], PYPI_VERSION, "holidays from"),
        to: matching(value["to"], PYPI_VERSION, "holidays to"),
        publishedAt,
      };
    }
    case "snowball": {
      return {
        pin: "snowball",
        from: snowballRef(value["from"], "snowball from"),
        to: snowballRef(value["to"], "snowball to"),
        publishedAt,
      };
    }
    case "courts-db": {
      return {
        pin: "courts-db",
        from: matching(value["from"], SHA, "courts-db from"),
        to: matching(value["to"], SHA, "courts-db to"),
        publishedAt,
        courtsJsonSha256: matching(
          value["courtsJsonSha256"],
          DIGEST,
          "courts-db courtsJsonSha256",
        ),
      };
    }
    case "reporters-db": {
      return {
        pin: "reporters-db",
        from: matching(value["from"], SHA, "reporters-db from"),
        to: matching(value["to"], SHA, "reporters-db to"),
        publishedAt,
      };
    }
    default: {
      return fail(`unknown pin ${JSON.stringify(value["pin"])}`);
    }
  }
};

export const parsePlan = (value: unknown): Plan => {
  if (!isRecord(value) || !Array.isArray(value["bumps"])) {
    return fail("the plan is not an object with a bumps list");
  }
  const bumps = value["bumps"].map(parseBump);
  if (new Set(bumps.map((bump) => bump.pin)).size !== bumps.length) {
    return fail("the plan moves a pin twice");
  }
  return {
    cutoff: matching(value["cutoff"], INSTANT, "cutoff"),
    bumps,
  };
};

// ---------------------------------------------------------------------------
// Upstream resolution

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
export type Upstream = {
  readonly fetch: Fetch;
  readonly githubToken?: string | undefined;
};

const GITHUB_API = "https://api.github.com";
const PYPI_HOLIDAYS = "https://pypi.org/pypi/holidays/json";
const SNOWBALL_REPO = "snowballstem/snowball";
const COURTS_DB_REPO = "freelawproject/courts-db";
const REPORTERS_DB_REPO = "freelawproject/reporters-db";
const DEFAULT_BRANCH = "main";

const get = async (upstream: Upstream, url: string): Promise<Response> => {
  const headers: Record<string, string> = url.startsWith(`${GITHUB_API}/`)
    ? {
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        ...(upstream.githubToken
          ? { authorization: `Bearer ${upstream.githubToken}` }
          : {}),
      }
    : {};
  const response = await upstream.fetch(url, {
    headers,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  return response.ok
    ? response
    : fail(`GET ${url} answered ${String(response.status)}`);
};

const getJson = async (upstream: Upstream, url: string): Promise<unknown> =>
  await (await get(upstream, url)).json();

const getList = async (
  upstream: Upstream,
  url: string,
  page = 1,
): Promise<unknown[]> => {
  if (page > MAX_PAGES) {
    return fail(`${url} has more than ${String(MAX_PAGES)} pages`);
  }
  const separator = url.includes("?") ? "&" : "?";
  const body = await getJson(
    upstream,
    `${url}${separator}per_page=100&page=${String(page)}`,
  );
  if (!Array.isArray(body)) {
    return fail(`${url} did not answer a list`);
  }
  return body.length < 100
    ? body
    : [...body, ...(await getList(upstream, url, page + 1))];
};

export const resolveHolidays = async (
  upstream: Upstream,
  current: string,
  cutoffMs: number,
): Promise<Bump | undefined> => {
  const body = await getJson(upstream, PYPI_HOLIDAYS);
  const releases =
    isRecord(body) && isRecord(body["releases"])
      ? body["releases"]
      : fail("PyPI answered without a releases map");
  let best: { version: string; publishedAt: string } | undefined;
  for (const [version, files] of Object.entries(releases)) {
    if (!PYPI_VERSION.test(version) || !Array.isArray(files)) {
      continue;
    }
    const uploads = files.map((file) =>
      isRecord(file) && typeof file["yanked"] === "boolean"
        ? {
            yanked: file["yanked"],
            at: matching(
              file["upload_time_iso_8601"],
              INSTANT,
              `holidays ${version} upload time`,
            ),
          }
        : fail(`holidays ${version} lists a malformed file`),
    );
    if (uploads.length === 0 || uploads.some((upload) => upload.yanked)) {
      continue;
    }
    // A release is as young as its newest file: pip may install any of them.
    const publishedAt = uploads
      .map((upload) => upload.at)
      .toSorted(
        (left, right) => instantMs(right, "upload") - instantMs(left, "upload"),
      )[0];
    if (
      publishedAt === undefined ||
      instantMs(publishedAt, "upload") > cutoffMs
    ) {
      continue;
    }
    if (best === undefined || compareVersions(version, best.version) > 0) {
      best = { version, publishedAt };
    }
  }
  return best === undefined || compareVersions(best.version, current) <= 0
    ? undefined
    : {
        pin: "holidays",
        from: current,
        to: best.version,
        publishedAt: best.publishedAt,
      };
};

type TagRef = {
  readonly tag: string;
  readonly type: "tag" | "commit";
  readonly sha: string;
};

const tagRefs = async (upstream: Upstream, repo: string): Promise<TagRef[]> =>
  (
    await getList(
      upstream,
      `${GITHUB_API}/repos/${repo}/git/matching-refs/tags/v`,
    )
  ).flatMap((entry): TagRef[] => {
    const ref = isRecord(entry) ? entry["ref"] : undefined;
    const tag =
      typeof ref === "string"
        ? /^refs\/tags\/(.+)$/u.exec(ref)?.[1]
        : undefined;
    // Only release-shaped tags are candidates; anything else is ignored.
    if (tag === undefined || !SNOWBALL_TAG.test(tag)) {
      return [];
    }
    const object = isRecord(entry) ? entry["object"] : undefined;
    const type = isRecord(object) ? object["type"] : undefined;
    if (type !== "tag" && type !== "commit") {
      return fail(`${repo} ${tag} points at a ${String(type)}`);
    }
    return [
      {
        tag,
        type,
        sha: matching(
          isRecord(object) ? object["sha"] : undefined,
          SHA,
          `${repo} ${tag}`,
        ),
      },
    ];
  });

/**
 * The commit a tag names and when it was published: the tagger date of an
 * annotated tag, else the commit date of a lightweight one.
 */
const resolveTag = async (
  upstream: Upstream,
  repo: string,
  ref: TagRef,
): Promise<{ commit: string; publishedAt: string }> => {
  if (ref.type === "commit") {
    const commit = await getJson(
      upstream,
      `${GITHUB_API}/repos/${repo}/git/commits/${ref.sha}`,
    );
    const committer = isRecord(commit) ? commit["committer"] : undefined;
    return {
      commit: ref.sha,
      publishedAt: matching(
        isRecord(committer) ? committer["date"] : undefined,
        INSTANT,
        `${repo} ${ref.tag} commit date`,
      ),
    };
  }
  const tag = await getJson(
    upstream,
    `${GITHUB_API}/repos/${repo}/git/tags/${ref.sha}`,
  );
  const object = isRecord(tag) ? tag["object"] : undefined;
  const tagger = isRecord(tag) ? tag["tagger"] : undefined;
  if (!isRecord(object) || object["type"] !== "commit") {
    return fail(`${repo} ${ref.tag} does not tag a commit`);
  }
  return {
    commit: matching(object["sha"], SHA, `${repo} ${ref.tag} commit`),
    publishedAt: matching(
      isRecord(tagger) ? tagger["date"] : undefined,
      INSTANT,
      `${repo} ${ref.tag} tag date`,
    ),
  };
};

type BranchState = { readonly sha: string; readonly since: string };

const compareStatus = async (
  upstream: Upstream,
  repo: string,
  base: string,
  head: string,
): Promise<unknown> => {
  const comparison = await getJson(
    upstream,
    `${GITHUB_API}/repos/${repo}/compare/${base}...${head}?per_page=1`,
  );
  return isRecord(comparison) ? comparison["status"] : undefined;
};

/** Whether `ancestor` is `descendant` or in its history. */
const reaches = async (
  upstream: Upstream,
  repo: string,
  ancestor: string,
  descendant: string,
): Promise<boolean> => {
  if (ancestor === descendant) {
    return true;
  }
  const status = await compareStatus(upstream, repo, ancestor, descendant);
  return status === "ahead" || status === "identical";
};

const branchHead = async (
  upstream: Upstream,
  repo: string,
): Promise<string> => {
  const head = await getJson(
    upstream,
    `${GITHUB_API}/repos/${repo}/git/ref/heads/${DEFAULT_BRANCH}`,
  );
  const object = isRecord(head) ? head["object"] : undefined;
  return matching(
    isRecord(object) ? object["sha"] : undefined,
    SHA,
    `${repo} ${DEFAULT_BRANCH} head`,
  );
};

/** The `rel="next"` target of a GitHub `Link` header. */
const nextPage = (response: Response): string | undefined => {
  for (const part of (response.headers.get("link") ?? "").split(",")) {
    const target = /^\s*<([^>]+)>\s*;\s*rel="next"\s*$/u.exec(part)?.[1];
    if (target !== undefined) {
      return target;
    }
  }
  return undefined;
};

/**
 * The default branch as it stood at the cutoff, by GitHub's own record of
 * when each push or merge landed on it. Commit and tagger dates are written
 * by whoever makes the commit, so a backdated commit would otherwise pass the
 * quarantine the moment it is pushed. The activity list pages by cursor, so
 * each page is reached through the previous page's `next` link.
 */
const branchAt = async (
  upstream: Upstream,
  repo: string,
  cutoffMs: number,
  cursor?: { url: string; page: number },
): Promise<BranchState> => {
  const { url, page } = cursor ?? {
    url: `${GITHUB_API}/repos/${repo}/activity?ref=refs/heads/${DEFAULT_BRANCH}&direction=desc&per_page=100`,
    page: 1,
  };
  if (page > MAX_PAGES) {
    return fail(
      `${repo} has no ${DEFAULT_BRANCH} activity before the cutoff in ${String(MAX_PAGES)} pages`,
    );
  }
  const response = await get(upstream, url);
  const body: unknown = await response.json();
  if (!Array.isArray(body)) {
    return fail(`${repo} activity is not a list`);
  }
  for (const entry of body) {
    const since = matching(
      isRecord(entry) ? entry["timestamp"] : undefined,
      INSTANT,
      `${repo} activity time`,
    );
    if (instantMs(since, `${repo} activity time`) <= cutoffMs) {
      if (!isRecord(entry) || entry["activity_type"] === "branch_deletion") {
        return fail(`${repo} ${DEFAULT_BRANCH} did not exist at the cutoff`);
      }
      return {
        sha: matching(entry["after"], SHA, `${repo} activity head`),
        since,
      };
    }
  }
  const next = nextPage(response);
  if (next === undefined) {
    return fail(`${repo} has no ${DEFAULT_BRANCH} activity before the cutoff`);
  }
  return next.startsWith(`${GITHUB_API}/repos/${repo}/activity?`)
    ? await branchAt(upstream, repo, cutoffMs, { url: next, page: page + 1 })
    : fail(`${repo} activity links outside its own list: ${next}`);
};

export const resolveSnowball = async (
  upstream: Upstream,
  current: SnowballRef,
  cutoffMs: number,
): Promise<Bump | undefined> => {
  const [refs, mainAtCutoff] = await Promise.all([
    tagRefs(upstream, SNOWBALL_REPO),
    branchAt(upstream, SNOWBALL_REPO, cutoffMs),
  ]);
  const pinned =
    refs.find((ref) => ref.tag === current.release) ??
    fail(`${SNOWBALL_REPO} no longer has the tag ${current.release}`);
  const newer = refs
    .filter((ref) => compareVersions(ref.tag, current.release) > 0)
    .toSorted((left, right) => compareVersions(right.tag, left.tag));
  const [pinnedNow, ...candidates] = await Promise.all(
    [pinned, ...newer].map(
      async (ref) => await resolveTag(upstream, SNOWBALL_REPO, ref),
    ),
  );
  if (pinnedNow?.commit !== current.commit) {
    return fail(
      `${SNOWBALL_REPO} ${current.release} now resolves to ${String(pinnedNow?.commit)}, not the pinned ${current.commit}; the tag moved`,
    );
  }
  // A tag qualifies when it is old enough by its own date and its commit was
  // already on the default branch at the cutoff, by GitHub's push record.
  const eligible = await Promise.all(
    candidates.map(
      async (candidate) =>
        instantMs(candidate.publishedAt, "tag date") <= cutoffMs &&
        (await reaches(
          upstream,
          SNOWBALL_REPO,
          candidate.commit,
          mainAtCutoff.sha,
        )),
    ),
  );
  const at = eligible.indexOf(true);
  const [ref, candidate] = [newer[at], candidates[at]];
  return ref === undefined || candidate === undefined
    ? undefined
    : {
        pin: "snowball",
        from: current,
        to: { release: ref.tag, commit: candidate.commit },
        publishedAt: candidate.publishedAt,
      };
};

const resolveBranchPin = async (
  upstream: Upstream,
  repo: string,
  current: string,
  cutoffMs: number,
): Promise<BranchState | undefined> => {
  const [head, atCutoff] = await Promise.all([
    branchHead(upstream, repo),
    branchAt(upstream, repo, cutoffMs),
  ]);
  // A pin that left the branch, by a rewind or a force push, fails the plan.
  if (!(await reaches(upstream, repo, current, head))) {
    return fail(
      `${repo} pin ${current} is no longer in the ${DEFAULT_BRANCH} history`,
    );
  }
  if (atCutoff.sha === current) {
    return undefined;
  }
  const status = await compareStatus(upstream, repo, current, atCutoff.sha);
  switch (status) {
    // A force push after the cutoff can abandon the head it had then while
    // keeping the pin; a candidate off the live branch would leave it again.
    case "ahead": {
      return (await reaches(upstream, repo, atCutoff.sha, head))
        ? atCutoff
        : fail(
            `${repo} ${DEFAULT_BRANCH} at the cutoff (${atCutoff.sha}) is no longer in its history`,
          );
    }
    // The pin is already past the quarantined head; never move back.
    case "behind": {
      return undefined;
    }
    default: {
      return fail(
        `${repo} pin ${current} is not on the ${DEFAULT_BRANCH} history of ${atCutoff.sha} (${String(status)})`,
      );
    }
  }
};

export const resolveCourtsDb = async (
  upstream: Upstream,
  current: string,
  cutoffMs: number,
): Promise<Bump | undefined> => {
  const next = await resolveBranchPin(
    upstream,
    COURTS_DB_REPO,
    current,
    cutoffMs,
  );
  if (next === undefined) {
    return undefined;
  }
  const courtsJson = await get(
    upstream,
    `https://raw.githubusercontent.com/${COURTS_DB_REPO}/${next.sha}/courts_db/data/courts.json`,
  );
  return {
    pin: "courts-db",
    from: current,
    to: next.sha,
    publishedAt: next.since,
    courtsJsonSha256: sha256Hex(new Uint8Array(await courtsJson.arrayBuffer())),
  };
};

export const resolveReportersDb = async (
  upstream: Upstream,
  current: string,
  cutoffMs: number,
): Promise<Bump | undefined> => {
  const next = await resolveBranchPin(
    upstream,
    REPORTERS_DB_REPO,
    current,
    cutoffMs,
  );
  return next === undefined
    ? undefined
    : {
        pin: "reporters-db",
        from: current,
        to: next.sha,
        publishedAt: next.since,
      };
};

export const resolvePlan = async (
  upstream: Upstream,
  pins: CurrentPins,
  now: Date,
  holds: PinHolds = PIN_HOLDS,
): Promise<Plan> => {
  const cutoffMs = now.getTime() - QUARANTINE_DAYS * DAY_MS;
  const resolvers: Record<PinId, () => Promise<Bump | undefined>> = {
    holidays: async () =>
      await resolveHolidays(upstream, pins.holidays, cutoffMs),
    snowball: async () =>
      await resolveSnowball(upstream, pins.snowball, cutoffMs),
    "courts-db": async () =>
      await resolveCourtsDb(upstream, pins.courtsDb.commit, cutoffMs),
    "reporters-db": async () =>
      await resolveReportersDb(upstream, pins.reportersDb, cutoffMs),
  };
  // One failure rejects the whole plan: no pin moves on partial information.
  const bumps = await Promise.all(
    PIN_IDS.filter((pin) => holds[pin] === undefined).map(
      async (pin) => await resolvers[pin](),
    ),
  );
  return {
    cutoff: new Date(cutoffMs).toISOString(),
    bumps: bumps.filter((bump): bump is Bump => bump !== undefined),
  };
};

// ---------------------------------------------------------------------------
// Applying a plan

/** Every rewritten source file; throws before returning if any edit fails. */
export const applyPlan = (
  plan: Plan,
  texts: SourceTexts,
): Map<string, string> => {
  const next = new Map(texts);
  const move = (slot: Slot, from: string, to: string) => {
    const text = textOf(next, slot.file);
    const pinned = readSlot(text, slot);
    if (pinned !== from) {
      fail(`${slot.file} pins ${pinned}; the plan moves it from ${from}`);
    }
    next.set(slot.file, writeSlot(text, slot, to));
  };
  for (const bump of plan.bumps) {
    switch (bump.pin) {
      case "holidays": {
        move(SLOTS.holidaysVersion, bump.from, bump.to);
        break;
      }
      case "snowball": {
        move(SLOTS.snowballRelease, bump.from.release, bump.to.release);
        move(SLOTS.snowballCommit, bump.from.commit, bump.to.commit);
        break;
      }
      case "courts-db": {
        const digest = readSlot(
          textOf(next, SLOTS.courtsDbDigest.file),
          SLOTS.courtsDbDigest,
        );
        move(SLOTS.courtsDbCommit, bump.from, bump.to);
        move(SLOTS.courtsDbDigest, digest, bump.courtsJsonSha256);
        break;
      }
      case "reporters-db": {
        move(SLOTS.reportersDbCommit, bump.from, bump.to);
        break;
      }
    }
  }
  return new Map([...next].filter(([file, text]) => texts.get(file) !== text));
};

// ---------------------------------------------------------------------------
// Regeneration

export type RegenerationJob = {
  readonly pins: readonly PinId[];
  readonly kind: "generator" | "tests";
  readonly label: string;
  readonly steps: readonly (readonly string[])[];
};

const PACKAGE_TESTS = [
  { name: "@stll/deadlines", dir: "packages/deadlines", pins: ["holidays"] },
  {
    name: "@stll/legal-morphology",
    dir: "packages/legal-morphology",
    pins: ["snowball"],
  },
  {
    name: "@stll/api-contract",
    dir: "packages/api-contract",
    pins: ["courts-db", "reporters-db"],
  },
] as const satisfies readonly {
  name: string;
  dir: string;
  pins: readonly PinId[];
}[];

/** Generators first, then the tests of every package a moved pin feeds. */
export const regenerationJobs = (
  plan: Plan,
  scratch: string,
): RegenerationJob[] => {
  const python = path.join(scratch, "holidays-venv", "bin", "python");
  const generators = plan.bumps.map((bump): RegenerationJob => {
    switch (bump.pin) {
      case "holidays": {
        return {
          pins: ["holidays"],
          kind: "generator",
          label: "holidays export and table",
          steps: [
            ["python3", "-m", "venv", path.join(scratch, "holidays-venv")],
            [
              python,
              "-m",
              "pip",
              "install",
              "--disable-pip-version-check",
              "--only-binary=:all:",
              `holidays==${bump.to}`,
            ],
            [python, "-I", SLOTS.holidaysVersion.file],
            ["bun", "scripts/generate-holidays.ts", "--write"],
          ],
        };
      }
      case "snowball": {
        return {
          pins: ["snowball"],
          kind: "generator",
          label: "Snowball stemmers",
          steps: [["bun", "scripts/generate-snowball-stemmers.ts", "--write"]],
        };
      }
      case "courts-db": {
        return {
          pins: ["courts-db"],
          kind: "generator",
          label: "US court directory",
          steps: [
            ["bun", "scripts/generate-us-courts.ts", "--refresh-courts-db"],
            ["bun", "scripts/generate-us-courts.ts", "--write"],
          ],
        };
      }
      case "reporters-db": {
        return {
          pins: ["reporters-db"],
          kind: "generator",
          label: "US reporter editions",
          steps: [["bun", "scripts/generate-us-reporters.ts", "--write"]],
        };
      }
      default: {
        return fail(`no generator for ${JSON.stringify(bump)}`);
      }
    }
  });
  const moved = new Set(plan.bumps.map((bump) => bump.pin));
  const tests = PACKAGE_TESTS.flatMap((suite): RegenerationJob[] => {
    const pins = suite.pins.filter((pin) => moved.has(pin));
    return pins.length === 0
      ? []
      : [
          {
            pins,
            kind: "tests",
            label: `${suite.name} tests`,
            steps: [["bun", "run", "--cwd", suite.dir, "test"]],
          },
        ];
  });
  return [...generators, ...tests];
};

export type Failure = {
  readonly pins: readonly PinId[];
  readonly kind: RegenerationJob["kind"];
  readonly label: string;
};

/** Failures as recorded by `regenerate`, held to the jobs the plan implies. */
export const parseFailures = (value: unknown, plan: Plan): Failure[] => {
  const jobs = regenerationJobs(plan, os.tmpdir());
  if (!isRecord(value) || !Array.isArray(value["failures"])) {
    return fail("the failure report is not an object with a failures list");
  }
  return value["failures"].map((entry): Failure => {
    const job =
      jobs.find(
        (candidate) => isRecord(entry) && candidate.label === entry["label"],
      ) ?? fail(`unknown failed job ${JSON.stringify(entry)}`);
    return { pins: job.pins, kind: job.kind, label: job.label };
  });
};

const runSteps = async (
  steps: readonly (readonly string[])[],
): Promise<boolean> => {
  const [step, ...rest] = steps;
  if (step === undefined) {
    return true;
  }
  process.stdout.write(`\n$ ${step.join(" ")}\n`);
  const child = Bun.spawn([...step], {
    cwd: REPO_ROOT,
    stdio: ["ignore", "inherit", "inherit"],
  });
  return (await child.exited) === 0 && (await runSteps(rest));
};

type ChangedPath = { readonly status: string; readonly file: string };

const changedPaths = (root: string): ChangedPath[] => {
  const status = Bun.spawnSync(
    ["git", "status", "--porcelain=v1", "-z", "--untracked-files=all"],
    { cwd: root },
  );
  if (status.exitCode !== 0) {
    return fail("git status failed");
  }
  return status.stdout
    .toString("utf-8")
    .split("\0")
    .filter((entry) => entry !== "")
    .map((entry) => ({ status: entry.slice(0, 2), file: entry.slice(3) }));
};

const owns = (plan: Plan, file: string) => {
  const pins = plan.bumps.map((bump) => bump.pin);
  return {
    source: pins.some((pin) => PIN_SOURCE_FILES[pin].includes(file)),
    generated: pins.some((pin) =>
      GENERATED_FILES[pin].some((pattern) => pattern.test(file)),
    ),
  };
};

/**
 * Splits the working tree's changes into the regenerated files the plan owns.
 * Pin sources are left out: the publishing side rewrites them itself. A
 * change anywhere else, a deletion or a rename fails the refresh.
 */
export const regeneratedFiles = (
  plan: Plan,
  changes: readonly ChangedPath[],
): string[] =>
  changes.flatMap(({ status, file }) => {
    const owner = owns(plan, file);
    if (owner.source) {
      return [];
    }
    if (!owner.generated || /[DRC]/u.test(status)) {
      return fail(
        `the refresh changed ${file} (${status.trim()}), which no moved pin owns`,
      );
    }
    return [file];
  });

const regenerate = async (plan: Plan, outDir: string): Promise<void> => {
  const scratch = path.join(os.tmpdir(), "upstream-pins-refresh");
  const failures: Failure[] = [];
  for (const job of regenerationJobs(plan, scratch)) {
    process.stdout.write(`\n== ${job.label}\n`);
    if (!(await runSteps(job.steps))) {
      failures.push({ pins: job.pins, kind: job.kind, label: job.label });
      process.stdout.write(`::warning::${job.label} failed\n`);
    }
  }
  const files = regeneratedFiles(plan, changedPaths(REPO_ROOT));
  await mkdir(outDir, { recursive: true });
  await Promise.all(
    files.map(async (file) => {
      await mkdir(path.dirname(path.join(outDir, file)), { recursive: true });
      await copyFile(path.join(REPO_ROOT, file), path.join(outDir, file));
    }),
  );
  await writeFile(
    path.join(outDir, FAILURES_FILE),
    `${JSON.stringify({ failures }, null, 2)}\n`,
  );
};

/** Regular files under `dir`, relative to it; a link or device fails. */
const regularFiles = async (dir: string, prefix = ""): Promise<string[]> => {
  const entries = await readdir(path.join(dir, prefix), {
    withFileTypes: true,
  });
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const relative = path.posix.join(prefix, entry.name);
      const stat = await lstat(path.join(dir, relative));
      if (stat.isDirectory()) {
        return regularFiles(dir, relative);
      }
      return stat.isFile()
        ? [relative]
        : fail(`${relative} in the regenerated files is not a regular file`);
    }),
  );
  return nested.flat();
};

const adopt = async (plan: Plan, fromDir: string): Promise<void> => {
  const files = (await regularFiles(fromDir)).filter(
    (file) => file !== FAILURES_FILE,
  );
  for (const file of files) {
    if (!owns(plan, file).generated) {
      fail(
        `the regenerated files include ${file}, which no moved pin generates`,
      );
    }
  }
  await Promise.all(
    files.map(async (file) => {
      await copyFile(path.join(fromDir, file), path.join(REPO_ROOT, file));
    }),
  );
  for (const { status, file } of changedPaths(REPO_ROOT)) {
    const owner = owns(plan, file);
    if (!(owner.source || owner.generated) || /[DRC]/u.test(status)) {
      fail(
        `the refresh changed ${file} (${status.trim()}), which no moved pin owns`,
      );
    }
  }
};

// ---------------------------------------------------------------------------
// Pull request body

const short = (sha: string) => sha.slice(0, 7);
const day = (instant: string) => instant.slice(0, 10);

const bumpRow = (bump: Bump): string => {
  switch (bump.pin) {
    case "holidays": {
      return `| holidays (PyPI) | ${bump.from} | ${bump.to} | ${day(bump.publishedAt)} | [v${bump.from}...v${bump.to}](https://github.com/vacanza/holidays/compare/v${bump.from}...v${bump.to}) |`;
    }
    case "snowball": {
      return `| Snowball | ${bump.from.release} (\`${short(bump.from.commit)}\`) | ${bump.to.release} (\`${short(bump.to.commit)}\`) | ${day(bump.publishedAt)} | [${bump.from.release}...${bump.to.release}](https://github.com/${SNOWBALL_REPO}/compare/${bump.from.release}...${bump.to.release}) |`;
    }
    case "courts-db":
    case "reporters-db": {
      const repo =
        bump.pin === "courts-db" ? COURTS_DB_REPO : REPORTERS_DB_REPO;
      return `| ${bump.pin} | \`${short(bump.from)}\` | \`${short(bump.to)}\` | ${day(bump.publishedAt)} | [${short(bump.from)}...${short(bump.to)}](https://github.com/${repo}/compare/${bump.from}...${bump.to}) |`;
    }
    default: {
      return fail(`no row for ${JSON.stringify(bump)}`);
    }
  }
};

const PIN_NAMES: Readonly<Record<PinId, string>> = {
  holidays: "holidays",
  snowball: "Snowball",
  "courts-db": "courts-db",
  "reporters-db": "reporters-db",
};

const holdLines = (holds: PinHolds): readonly string[] => {
  const held = PIN_IDS.flatMap((pin) => {
    const reason = holds[pin];
    return reason === undefined ? [] : [`- ${PIN_NAMES[pin]}: ${reason}`];
  });
  return held.length === 0
    ? []
    : ["Held, so this refresh does not move them:", "", ...held, ""];
};

export const renderBody = (
  plan: Plan,
  failures: readonly Failure[],
  holds: PinHolds = PIN_HOLDS,
): string =>
  [
    `Moves pinned upstream inputs to the newest upstream version published at least ${String(QUARANTINE_DAYS)} days before this refresh (on or before ${day(plan.cutoff)}), and regenerates the files each one feeds.`,
    "",
    "| Input | From | To | Published | Upstream changes |",
    "| --- | --- | --- | --- | --- |",
    ...plan.bumps.map(bumpRow),
    "",
    ...(plan.bumps.some(({ pin }) => REVIEWED.has(pin))
      ? [REVIEW_REQUIRED, ""]
      : []),
    ...holdLines(holds),
    ...(failures.length === 0
      ? [REFRESH_PASSED]
      : [
          "These steps failed in the refresh run, so this pull request stays a draft and is not merged automatically:",
          "",
          ...failures.map(
            (failure) => `- ${failure.label} (${failure.pins.join(", ")})`,
          ),
        ]),
    "",
  ].join("\n");

// ---------------------------------------------------------------------------
// Command line

const option = (name: string): string => {
  const at = process.argv.indexOf(name);
  const value = at === -1 ? undefined : process.argv[at + 1];
  return value ?? fail(`${name} is required`);
};

const readJson = async (file: string): Promise<unknown> =>
  JSON.parse(await readFile(file, "utf-8")) as unknown;

const main = async (): Promise<void> => {
  const command = process.argv[2] ?? "";
  switch (command) {
    case "resolve": {
      const now = process.argv.includes("--now")
        ? new Date(instantMs(option("--now"), "--now"))
        : new Date();
      const plan = await resolvePlan(
        { fetch, githubToken: process.env["GITHUB_TOKEN"] },
        readCurrentPins(await readSourceTexts()),
        now,
      );
      process.stdout.write(`${JSON.stringify(plan)}\n`);
      return;
    }
    case "apply": {
      const plan = parsePlan(await readJson(option("--plan")));
      const changed = applyPlan(plan, await readSourceTexts());
      await Promise.all(
        [...changed].map(async ([file, text]) => {
          await writeFile(path.join(REPO_ROOT, file), text, "utf-8");
        }),
      );
      return;
    }
    case "regenerate": {
      await regenerate(
        parsePlan(await readJson(option("--plan"))),
        option("--out"),
      );
      return;
    }
    case "adopt": {
      await adopt(
        parsePlan(await readJson(option("--plan"))),
        option("--from"),
      );
      return;
    }
    case "body": {
      const plan = parsePlan(await readJson(option("--plan")));
      process.stdout.write(
        renderBody(
          plan,
          parseFailures(await readJson(option("--failures")), plan),
        ),
      );
      return;
    }
    default: {
      fail(
        `usage: refresh-upstream-pins.ts resolve|apply|regenerate|adopt|body (got ${command})`,
      );
    }
  }
};

if (import.meta.main) {
  await main();
}
