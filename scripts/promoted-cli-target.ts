import {
  DAY_SECONDS,
  readPackageManifest,
  type RegistryFetch,
} from "./check-npm-publish-lag";
import {
  selectPromotedRelease,
  STABLE_RELEASE_TAG,
} from "./promoted-release-policy";

type GitResult = { exitCode: number; stdout: string; stderr: string };
export type GitRunner = (args: readonly string[]) => GitResult;

/**
 * Reads local objects only. In a partial clone a missing blob fails the read at
 * once instead of being fetched on demand, without a retry or a deadline;
 * PREFETCH_COMMAND makes them local first.
 */
export const git: GitRunner = (args) => {
  const result = Bun.spawnSync(["git", ...args], {
    env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: result.exitCode ?? 1,
    stdout: new TextDecoder().decode(result.stdout),
    stderr: new TextDecoder().decode(result.stderr),
  };
};

/** Fetches every object the promotion and published version checks read. */
export const PREFETCH_COMMAND =
  "bun scripts/check-published-versions.ts --prefetch";

/** One line saying what a failed read was of, why, and how to proceed. */
export const unreadableMessage = (
  subject: string,
  { exitCode, stderr }: GitResult,
): string => {
  const cause =
    stderr.trim().replaceAll(/\s+/gu, " ") ||
    `git exited with ${String(exitCode)}`;
  return `cannot read ${subject} (${cause}); run \`git fetch --tags origin\` and \`${PREFETCH_COMMAND}\`, then check again`;
};

export const CLI_MANIFEST = "packages/cli/package.json";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const RELEASE_PAGE_SIZE = 100;
/**
 * Releases a read may see appear while it pages: each one created mid-read
 * shifts the listing by one entry, so one page more than the first response
 * counted covers any read that finishes in seconds.
 */
const RELEASE_PAGES_GROWN_DURING_READ = 1;
/**
 * The page bound when a first response names a next page but no last one:
 * GitHub may omit `last` when it cannot count the listing, so the read follows
 * `next` up to this many pages (10,000 releases) and fails closed beyond it.
 */
const RELEASE_PAGES_WITHOUT_STATED_LAST = 100;

/**
 * The page number a GitHub `Link` header names for `rel`, or null when it
 * names none. GitHub omits the header when the listing fits one page.
 */
export const linkedPage = (
  link: string | null,
  rel: "last" | "next",
): number | null => {
  for (const part of link?.split(",") ?? []) {
    const [target = "", ...params] = part
      .split(";")
      .map((segment) => segment.trim());
    if (
      !params.includes(`rel="${rel}"`) ||
      !target.startsWith("<") ||
      !target.endsWith(">")
    ) {
      continue;
    }
    const page = Number(new URL(target.slice(1, -1)).searchParams.get("page"));
    return Number.isSafeInteger(page) && page > 0 ? page : null;
  }
  return null;
};

type ReadPromotionOptions = {
  fetchImpl: RegistryFetch;
  timeoutMs: number;
  githubToken: string | undefined;
  releasesApiUrl: string;
};

// GitHub publishes stable releases after promotion and verification. The checked-in
// changelog dates are updated only at the next release cut and can be stale here.
// An authenticated read avoids the shared unauthenticated rate limit of hosted
// runners; local runs without a token stay anonymous.
const readPromotion = async ({
  fetchImpl,
  timeoutMs,
  githubToken,
  releasesApiUrl,
}: ReadPromotionOptions) => {
  const manifest = new Map<string, string>();
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
  };
  if (githubToken !== undefined && githubToken !== "") {
    headers["Authorization"] = `Bearer ${githubToken}`;
  }
  try {
    // Every stable release counts, however many package releases sit between
    // them, so the read covers the whole listing. Its bound is the page count
    // the first response states; only a response that states none falls back
    // to a fixed ceiling.
    let pageBound = 1;
    for (let page = 1; page <= pageBound; page += 1) {
      const response = await fetchImpl(
        `${releasesApiUrl}?per_page=${RELEASE_PAGE_SIZE}&page=${page}`,
        { signal: AbortSignal.timeout(timeoutMs), headers },
      );
      if (!response.ok) {
        return {
          status: "unavailable" as const,
          reason: "http_status" as const,
          message: `Releases API returned HTTP ${response.status}; retry the registry journey after checking API availability and rate limits.`,
        };
      }
      const releases: unknown = await response.json();
      if (!Array.isArray(releases)) {
        return {
          status: "invalid" as const,
          message: "Invalid release listing; check the Releases API contract.",
        };
      }
      for (const release of releases) {
        if (
          !isRecord(release) ||
          typeof release["tag_name"] !== "string" ||
          typeof release["draft"] !== "boolean" ||
          typeof release["prerelease"] !== "boolean"
        ) {
          return {
            status: "invalid" as const,
            message: "Invalid release entry; check the Releases API contract.",
          };
        }
        if (
          release["draft"] ||
          release["prerelease"] ||
          !STABLE_RELEASE_TAG.test(release["tag_name"])
        ) {
          continue;
        }
        if (typeof release["published_at"] !== "string") {
          return {
            status: "invalid" as const,
            message: "Published stable release has no publication time.",
          };
        }
        manifest.set(release["tag_name"], release["published_at"]);
      }
      const link = response.headers.get("link");
      if (page === 1) {
        const lastPage = linkedPage(link, "last");
        pageBound =
          lastPage === null
            ? RELEASE_PAGES_WITHOUT_STATED_LAST
            : lastPage + RELEASE_PAGES_GROWN_DURING_READ;
      }
      if (linkedPage(link, "next") === null) {
        return selectPromotedRelease(Object.fromEntries(manifest));
      }
    }
    return {
      status: "invalid" as const,
      message:
        "The release listing still names a next page past its page bound (the count its first page stated, or the fixed ceiling when it stated none); check the Releases API pagination.",
    };
  } catch (error) {
    return {
      status: "unavailable" as const,
      reason:
        error instanceof DOMException &&
        (error.name === "TimeoutError" || error.name === "AbortError")
          ? ("timeout" as const)
          : ("contract_error" as const),
      message:
        "Could not read release metadata; retry the registry journey after checking the Releases API.",
    };
  }
};

type ReadPromotedCliTargetOptions = {
  now: number;
  timeoutMs: number;
  gitRunner?: GitRunner;
  promotionFetch?: RegistryFetch;
  githubToken?: string | undefined;
  releasesApiUrl?: string;
};

export const readPromotedCliTarget = async ({
  now,
  timeoutMs,
  gitRunner = git,
  promotionFetch = fetch,
  githubToken,
  releasesApiUrl = "https://api.github.com/repos/stella/stella/releases",
}: ReadPromotedCliTargetOptions) => {
  const promotion = await readPromotion({
    fetchImpl: promotionFetch,
    timeoutMs,
    githubToken,
    releasesApiUrl,
  });
  if (promotion.status !== "resolved") {
    return {
      status: "failed" as const,
      reason:
        promotion.status === "unavailable"
          ? ("promotion_unavailable" as const)
          : ("contract_error" as const),
      message: promotion.message,
    };
  }
  const promoted = gitRunner(["show", `${promotion.ref}:${CLI_MANIFEST}`]);
  if (promoted.exitCode !== 0) {
    return {
      status: "failed" as const,
      reason: "contract_error" as const,
      message: unreadableMessage(`${promotion.ref}:${CLI_MANIFEST}`, promoted),
    };
  }
  const target = readPackageManifest({
    directory: "cli",
    text: promoted.stdout,
    policy: "journey",
  });
  if (target === undefined) {
    return {
      status: "failed" as const,
      reason: "contract_error" as const,
      message: `${promotion.ref}:${CLI_MANIFEST} is not a valid CLI manifest; check the released commit`,
    };
  }
  if (promotion.promotedAt > now) {
    return {
      status: "failed" as const,
      reason: "contract_error" as const,
      message: `${promotion.ref} is published after the check time; check the runner clock and the release metadata`,
    };
  }
  let promotedAt = promotion.promotedAt;
  for (const previous of promotion.promotions) {
    if (previous.ref === promotion.ref) {
      continue;
    }
    const previousManifest = gitRunner([
      "show",
      `${previous.ref}:${CLI_MANIFEST}`,
    ]);
    if (previousManifest.exitCode !== 0) {
      // Only a release whose tree lists no manifest predates the CLI. Skipping
      // one that merely could not be read would renew the publication grace.
      const listed = gitRunner([
        "ls-tree",
        "--name-only",
        previous.ref,
        "--",
        CLI_MANIFEST,
      ]);
      if (listed.exitCode !== 0 || listed.stdout.trim() !== "") {
        return {
          status: "failed" as const,
          reason: "contract_error" as const,
          message: unreadableMessage(
            `${previous.ref}:${CLI_MANIFEST}`,
            previousManifest,
          ),
        };
      }
      continue;
    }
    const previousTarget = readPackageManifest({
      directory: "cli",
      text: previousManifest.stdout,
      policy: "journey",
    });
    if (previousTarget?.version === target.version) {
      promotedAt = Math.min(promotedAt, previous.promotedAt);
    }
  }
  return {
    status: "resolved" as const,
    version: target.version,
    ref: promotion.ref,
    promotedAt,
    deadline: new Date((promotedAt + DAY_SECONDS) * 1000).toISOString(),
  };
};
