import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { isPathStrictlyInside } from "../packages/portable-path/src/index";
import { childExitStatus } from "../packages/scripts/src/child-exit-status";
import mirrorImages from "./ci-service-images.json" with { type: "json" };

const canonicalTag = (tagged: string) => {
  if (/^docker\.io\/[^/]+$/u.test(tagged)) {
    return tagged.replace("docker.io/", "docker.io/library/");
  }
  const first = tagged.split("/").at(0) ?? tagged;
  if (first.includes(".") || first.includes(":")) {
    return tagged.includes("/") ? tagged : `docker.io/library/${tagged}`;
  }
  return tagged.includes("/")
    ? `docker.io/${tagged}`
    : `docker.io/library/${tagged}`;
};

const canonicalImage = (reference: string) => {
  const [tagged = reference, digest] = reference.split("@");
  const canonical = canonicalTag(tagged);
  return digest ? `${canonical}@${digest}` : canonical;
};

const needsMirror = (reference: string) =>
  !reference.startsWith("public.ecr.aws/") &&
  !/^[^/]+\.dkr\.ecr\.[^/]+\.amazonaws\.com\//u.test(reference);

// Read literals in service declarations, shell commands and Dockerfile bases.
// The reachability walk below also follows files holding image variables.
const extractImageReferences = (text: string): string[] => {
  const sources = new Set<string>();
  const active = text
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("#"))
    .join("\n");
  const pattern =
    /(?<![\w/:.-])((?:[a-z0-9.-]+\/)*[a-z0-9.-]+:[A-Za-z0-9_.-]+@sha256:[a-f0-9]{64})(?![a-f0-9])/gu;
  for (const match of active.matchAll(pattern)) {
    const reference = match.at(1);
    if (reference) {
      sources.add(canonicalImage(reference));
    }
  }
  // Also catch new tag-only image declarations and literal docker operands.
  const declarations =
    /(?:\bimage:\s*["']?|\b(?:[A-Za-z_]\w*_)?image=\s*["']?|^FROM\s+(?:--platform=\S+\s+)?|\bdocker\s+pull\s+)((?:[a-z0-9.-]+\/)*[a-z0-9.-]+:[A-Za-z0-9_.-]+)(?:@sha256:[a-f0-9]{64})?/gmu;
  for (const match of active.matchAll(declarations)) {
    const reference = match.at(1);
    if (reference && !match[0].includes("@sha256:")) {
      sources.add(canonicalImage(reference));
    }
  }
  const commands = active.replaceAll(/\\\r?\n/gu, " ");
  for (const command of commands.matchAll(
    /\bdocker\s+(?:run|pull)\s+[^\n]+/gu,
  )) {
    for (const token of command[0].split(/\s+/u)) {
      const reference = token.replaceAll(/^["']|["';]$/gu, "");
      if (
        /^(?:[a-z0-9.-]+\/)*[a-z][a-z0-9.-]*:[A-Za-z0-9_.-]+(?:@sha256:[a-f0-9]{64})?$/u.test(
          reference,
        )
      ) {
        sources.add(canonicalImage(reference));
      }
    }
  }
  return [...sources].filter(needsMirror).toSorted();
};

export const collectImageReferences = async (
  root: string,
): Promise<string[]> => {
  const queue = [
    ...new Bun.Glob(".github/{workflows,actions}/**/*.{yml,yaml}").scanSync({
      cwd: root,
    }),
  ];
  const visited = new Set<string>();
  const sources = new Set<string>();
  const localImages = new Set<string>();
  while (queue.length > 0) {
    const relative = queue.pop();
    if (
      !relative ||
      visited.has(relative) ||
      /\.test\.(?:sh|ts)$/u.test(relative)
    ) {
      continue;
    }
    visited.add(relative);
    const absolute = path.resolve(root, relative);
    if (
      !isPathStrictlyInside(root, absolute) ||
      !existsSync(absolute) ||
      !statSync(absolute).isFile()
    ) {
      continue;
    }
    const text = await Bun.file(absolute).text();
    for (const match of text.matchAll(
      /(?:--tag|-t)\s+["']?([a-z0-9./-]+:[A-Za-z0-9_.-]+)/gu,
    )) {
      const image = match.at(1);
      if (image) {
        localImages.add(canonicalImage(image));
      }
    }
    for (const reference of extractImageReferences(text)) {
      sources.add(reference);
    }
    // Checkout directories may prefix the same repository-relative path.
    // Tokenize once before checking suffixes; a failing suffix must not
    // restart a directory walk at every slash in a long path.
    const files = /[\w./-]+/gu;
    for (const match of text.matchAll(files)) {
      let candidate = match[0].replace(/^\/+/u, "");
      if (
        !candidate.includes("/") ||
        !(
          /\.(?:sh|txt|ya?ml)$/u.test(candidate) ||
          candidate.endsWith("/Dockerfile") ||
          candidate.endsWith(".Dockerfile")
        )
      ) {
        continue;
      }
      while (
        !existsSync(path.join(root, candidate)) &&
        candidate.includes("/")
      ) {
        candidate = candidate.slice(candidate.indexOf("/") + 1);
      }
      if (existsSync(path.join(root, candidate))) {
        queue.push(candidate);
      }
    }
    for (const command of text
      .replaceAll(/\\\r?\n/gu, " ")
      .matchAll(/\bdocker\s+compose\s+[^\n]+/gu)) {
      if (!/(?:^|\s)(?:-f|--file)(?:\s|=)/u.test(command[0])) {
        queue.push("docker-compose.yml");
      }
    }
  }
  return [...sources].filter((source) => !localImages.has(source)).toSorted();
};

type MirrorImage = { source: string; name: string; upstream?: string };

/**
 * The registry each declared upstream names. An entry declares which one its
 * source comes from; validation checks the declaration against the source,
 * and the merge-group fallback decision reads only the declaration.
 */
const UPSTREAM_REGISTRIES = new Map([
  ["docker-hub", "docker.io"],
  ["mcr", "mcr.microsoft.com"],
  ["ghcr", "ghcr.io"],
]);

// A pinned source: a registry host, a lowercase repository path, a tag AND a
// digest. Docker Hub's other host names are refused, so one repository has
// one spelling; repositoryIdentity folds them anyway before any comparison.
const SOURCE_PATTERN =
  /^(?<registry>[a-z0-9]+(?:[.-][a-z0-9]+)+)\/(?<path>[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*):[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}@sha256:[a-f0-9]{64}$/u;
const DOCKER_HUB_ALIASES = new Set([
  "index.docker.io",
  "registry-1.docker.io",
  "registry.hub.docker.com",
]);

/** The upstream repository a pinned source copies, or undefined if invalid. */
export const repositoryIdentity = (source: string) => {
  const groups = SOURCE_PATTERN.exec(source)?.groups;
  const registryName = groups?.["registry"];
  const repositoryPath = groups?.["path"];
  if (registryName === undefined || repositoryPath === undefined) {
    return undefined;
  }
  const registry = DOCKER_HUB_ALIASES.has(registryName)
    ? "docker.io"
    : registryName;
  return registry === "docker.io" && !repositoryPath.includes("/")
    ? `${registry}/library/${repositoryPath}`
    : `${registry}/${repositoryPath}`;
};

const isMirrorImage = (entry: unknown): entry is MirrorImage =>
  typeof entry === "object" &&
  entry !== null &&
  "source" in entry &&
  typeof entry.source === "string" &&
  "name" in entry &&
  typeof entry.name === "string" &&
  (!("upstream" in entry) || typeof entry.upstream === "string");

export const mirrorImageReference = ({ source, name }: MirrorImage) => {
  const separator = source.indexOf("@");
  assert.ok(separator !== -1, `Unpinned mirror source: ${source}`);
  const tagged = source.slice(0, separator);
  const digest = source.slice(separator + 1);
  const tag = tagged.slice(tagged.lastIndexOf(":") + 1);
  return `ghcr.io/stella/ci-mirror/${name}:${tag}@${digest}`;
};

export const compareCiMirrorReferences = (
  references: readonly string[],
  images: readonly MirrorImage[],
) => {
  const expected = new Set(
    images.flatMap((image) => [image.source, mirrorImageReference(image)]),
  );
  return references
    .filter((reference) => !expected.has(canonicalImage(reference)))
    .map((reference) => `Unknown or digest-mismatched CI image: ${reference}`);
};

type ResolveImageOptions = {
  reference: string;
  enabled: boolean;
  available: (reference: string) => Promise<boolean>;
  /** Called for a mirrored image when mirroring is disabled for the run. */
  disabled?: (mirror: string) => Promise<void> | void;
};

export const resolveImageReference = async ({
  reference,
  enabled,
  available,
  disabled,
}: ResolveImageOptions) => {
  const canonical = canonicalImage(reference);
  const image = mirrorImages.find(({ source }) => source === canonical);
  if (!image) {
    return reference;
  }
  if (!enabled) {
    await disabled?.(mirrorImageReference(image));
    return reference;
  }
  const mirror = mirrorImageReference(image);
  return (await available(mirror)) ? mirror : reference;
};

type InspectResult = { ok: boolean; detail: string };
type MirrorLookup = {
  state: "available" | "absent" | "unreachable";
  detail: string;
};

// A registry answers "not found" for a digest it does not hold; that answer
// does not change on retry. Other failures are retried before falling back.
const MIRROR_RETRY_DELAYS_MS = [2000, 5000];

export const inspectMirror = async (
  reference: string,
  inspect: (reference: string) => Promise<InspectResult>,
  wait: (milliseconds: number) => Promise<void>,
  delays: readonly number[] = MIRROR_RETRY_DELAYS_MS,
): Promise<MirrorLookup> => {
  for (let attempt = 0; ; attempt += 1) {
    const result = await inspect(reference);
    if (result.ok) {
      return { state: "available", detail: "" };
    }
    const detail =
      result.detail
        .split("\n")
        .map((line) => line.trim())
        .findLast(Boolean)
        ?.slice(0, 300) ?? "no registry output";
    if (/\bnot found\b/iu.test(detail)) {
      return { state: "absent", detail };
    }
    const delay = delays.at(attempt);
    if (delay === undefined) {
      return { state: "unreachable", detail };
    }
    await wait(delay);
  }
};

const annotation = (text: string) =>
  text.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");

/**
 * A merge group uses the CI mirror or fails: every shard falling back at once
 * is what exhausts the upstream pull limit. Pull request and other runs warn
 * and fall back to the pinned upstream image.
 */
export const mirrorRequired = (eventName: string | undefined) =>
  eventName === "merge_group";

const PIN_CHANGE_HINT =
  "A pull request that changes scripts/ci-service-images.json is mirrored before it is queued. A maintainer runs: gh workflow run mirror-ci-service-images.yml -R stella/stella --ref main -f pins-ref=<pull request branch> and queues the pull request again once that run succeeds.";

export const mirrorFallback = ({
  reference,
  lookup,
  required,
}: {
  reference: string;
  lookup: MirrorLookup;
  required: boolean;
}) => {
  if (required && lookup.state === "absent") {
    return {
      fail: true,
      message: `::error title=ci-mirror-missing::${annotation(
        `${reference} is not in the CI mirror. ${PIN_CHANGE_HINT}`,
      )}`,
    };
  }
  if (required) {
    return {
      fail: true,
      message: `::error title=ci-mirror-unreachable::${annotation(
        `The CI mirror lookup for ${reference} failed (${lookup.detail}). This run does not fall back to the upstream registry.`,
      )}`,
    };
  }
  return {
    fail: false,
    message: `::warning title=ci-mirror-fallback::${annotation(
      `CI mirror ${lookup.state} (${lookup.detail}): ${reference}; using the pinned upstream image`,
    )}`,
  };
};

export const disabledMirror = ({
  reference,
  required,
}: {
  reference: string;
  required: boolean;
}) =>
  required
    ? {
        fail: true,
        message: `::error title=ci-mirror-disabled::${annotation(
          `Mirroring is disabled for this run (the registry login failed or no token is available), but this run must use the CI mirror for ${reference}. It does not fall back to the upstream registry.`,
        )}`,
      }
    : {
        fail: false,
        message: `::warning title=ci-mirror-fallback::${annotation(
          `CI mirror disabled: ${reference}; using the pinned upstream image`,
        )}`,
      };

/** Limits on a branch's pin list mirrored before it is queued. */
export const BRANCH_PIN_LIMITS = {
  bytes: 64 * 1024,
  entries: 64,
  newPins: 4,
};

/**
 * The new pins a dispatched mirror run may copy from a branch's pin list
 * before the branch is queued. main's own list is the allowlist: each mirror
 * name keeps the upstream repository it has on main, and a repository main
 * mirrors keeps its names. A new image family is not copied: its merge group
 * pulls it from upstream (newImageFamily) and the push trigger mirrors it.
 */
export const branchPins = (
  text: string,
  main: readonly MirrorImage[],
  limits = BRANCH_PIN_LIMITS,
): { images: MirrorImage[]; problems: string[] } => {
  const refuse = (problem: string) => ({ images: [], problems: [problem] });
  if (new TextEncoder().encode(text).length > limits.bytes) {
    return refuse(`The pin list exceeds ${limits.bytes} bytes`);
  }
  let inventory: unknown;
  try {
    inventory = JSON.parse(text);
  } catch {
    return refuse("The pin list is not valid JSON");
  }
  if (!Array.isArray(inventory) || !inventory.every(isMirrorImage)) {
    return refuse("The pin list must list source and name strings");
  }
  if (inventory.length > limits.entries) {
    return refuse(`The pin list has more than ${limits.entries} entries`);
  }
  const images = inventory.map(({ source, name, upstream }) =>
    upstream === undefined ? { source, name } : { source, name, upstream },
  );
  const problems = compareMirrorImages(
    images.map(({ source }) => source),
    images,
  );
  // Every entry's name-to-repository mapping is checked, unchanged ones
  // included, so a rename never passes by keeping its source.
  for (const problem of mappingProblems(images, main)) {
    problems.push(problem);
  }
  const reviewed = new Set(main.map(({ source }) => source));
  const baseNames = new Set(main.map(({ name }) => name));
  // A new image family (a name and a repository main has neither of) is not
  // mirrored before review: its pull request and merge group pull it from
  // upstream (newImageFamily), and the push trigger mirrors it once merged.
  const added = images.filter(
    ({ source, name }) => !reviewed.has(source) && baseNames.has(name),
  );
  if (added.length > limits.newPins) {
    problems.push(
      `The pin list adds ${added.length} digests; at most ${limits.newPins} are mirrored before review`,
    );
  }
  return problems.length > 0
    ? { images: [], problems }
    : { images: added, problems };
};

/**
 * Names and repositories must keep their base mapping: a base name copies
 * the repository it copies on the base, and a repository the base mirrors
 * keeps the base's names. Repositories are compared as identities.
 */
export const mappingProblems = (
  images: readonly MirrorImage[],
  base: readonly MirrorImage[],
) => {
  const problems: string[] = [];
  const repositories = new Map(
    base.map(({ source, name }) => [name, repositoryIdentity(source)]),
  );
  const names = new Map<string, string[]>();
  for (const { source, name } of base) {
    const identity = repositoryIdentity(source);
    if (identity !== undefined) {
      names.set(identity, [...(names.get(identity) ?? []), name]);
    }
  }
  for (const { source, name } of images) {
    const identity = repositoryIdentity(source);
    if (identity === undefined) {
      problems.push(`Invalid mirror source: ${source}`);
      continue;
    }
    const repository = repositories.get(name);
    if (repository !== undefined && repository !== identity) {
      problems.push(
        `Mirror name ${name} copies ${repository} on main, not ${identity}`,
      );
    }
    const existing = names.get(identity);
    if (repository === undefined && existing !== undefined) {
      problems.push(
        `Mirror name ${name} copies ${identity}, which main mirrors as ${existing.join(", ")}; a renamed image merges through review first`,
      );
    }
  }
  return problems;
};

/**
 * An image a pull request introduces, under a name and from an upstream
 * repository the base branch has neither of, cannot be in the mirror before
 * merge; it is pulled from its pinned upstream instead. Renaming an image the
 * base already mirrors does not qualify, and without a readable base list
 * nothing does.
 */
export const newImageFamily = (
  image: MirrorImage,
  base: readonly MirrorImage[] | undefined,
) => {
  const identity = repositoryIdentity(image.source);
  return (
    base !== undefined &&
    identity !== undefined &&
    validateInventory([image]).length === 0 &&
    !base.some(
      (entry) =>
        entry.name === image.name ||
        repositoryIdentity(entry.source) === identity,
    )
  );
};

/** The base commit GitHub records for the run, never one the head names. */
export const eventBaseSha = (eventName: string | undefined, event: unknown) => {
  let sha: unknown;
  if (typeof event !== "object" || event === null) {
    return undefined;
  }
  if (eventName === "pull_request" && "pull_request" in event) {
    const pullRequest = event.pull_request;
    if (
      typeof pullRequest === "object" &&
      pullRequest !== null &&
      "base" in pullRequest &&
      typeof pullRequest.base === "object" &&
      pullRequest.base !== null &&
      "sha" in pullRequest.base
    ) {
      sha = pullRequest.base.sha;
    }
  } else if (eventName === "merge_group" && "merge_group" in event) {
    const group = event.merge_group;
    if (typeof group === "object" && group !== null && "base_sha" in group) {
      sha = group.base_sha;
    }
  }
  return typeof sha === "string" && /^[0-9a-f]{40}$/u.test(sha)
    ? sha
    : undefined;
};

const gitShow = async (object: string) => {
  const child = Bun.spawn(["git", "show", object], {
    stdout: "pipe",
    stderr: "ignore",
  });
  const text = await new Response(child.stdout).text();
  return (await child.exited) === 0 ? text : undefined;
};

let baseInventory: Promise<MirrorImage[] | undefined> | undefined;
const readBaseInventory = async () => {
  const sha = eventBaseSha(process.env["GITHUB_EVENT_NAME"], readEvent());
  if (sha === undefined) {
    return undefined;
  }
  const object = `${sha}:scripts/ci-service-images.json`;
  let text = await gitShow(object);
  if (text === undefined) {
    // A shallow checkout may lack the base commit; fetch only that commit.
    const fetch = Bun.spawn(
      [
        "bash",
        path.join(import.meta.dir, "retry.sh"),
        "git",
        "fetch",
        "--no-tags",
        "--depth",
        "1",
        "origin",
        sha,
      ],
      { stdout: "ignore", stderr: "inherit" },
    );
    if ((await fetch.exited) === 0) {
      text = await gitShow(object);
    }
  }
  if (text === undefined) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    // An invalid base list exempts nothing.
    return Array.isArray(parsed) &&
      parsed.every(isMirrorImage) &&
      validateInventory(parsed).length === 0
      ? parsed
      : undefined;
  } catch {
    return undefined;
  }
};
const readBase = async () => {
  baseInventory ??= readBaseInventory();
  return baseInventory;
};

/** The inventory entry a pinned reference names, in any accepted spelling. */
export const inventoryEntry = (reference: string) =>
  mirrorImages.find(({ source }) => source === canonicalImage(reference));

const imageFor = (mirror: string) =>
  mirrorImages.find((image) => mirrorImageReference(image) === mirror);

/**
 * Whether this runner is logged in to the mirror's registry. docker login
 * records a registry under "auths" (even when a credential store holds the
 * secret) or names a helper for it; docker logout removes it.
 */
export const mirrorLoginPresent = (config: unknown) => {
  if (typeof config !== "object" || config === null) {
    return false;
  }
  const registries = (key: string) => {
    const value =
      key in config
        ? Object.entries(config).find(([name]) => name === key)?.[1]
        : undefined;
    return typeof value === "object" && value !== null
      ? Object.keys(value)
      : [];
  };
  return [...registries("auths"), ...registries("credHelpers")].some(
    (registry) => registry === "ghcr.io" || registry === "https://ghcr.io",
  );
};

const readDockerConfig = (): unknown => {
  const directory =
    process.env["DOCKER_CONFIG"] ??
    path.join(process.env["HOME"] ?? "", ".docker");
  try {
    return JSON.parse(
      readFileSync(path.join(directory, "config.json"), "utf-8"),
    );
  } catch {
    return undefined;
  }
};

/**
 * What a run does when the mirror cannot serve an image. Only a merge group
 * requires the mirror, and only where the mirror's answer is authoritative:
 * - an entry that declares no upstream fails, with no exception;
 * - an entry from another upstream than Docker Hub falls back;
 * - a Docker Hub entry fails only when the runner is logged in to the
 *   mirror, so that "not found" and lookup errors are real answers; without
 *   a login the lookup proves nothing and the entry falls back, as it did
 *   before the mirror was required;
 * - a Docker Hub image family new to the base branch falls back.
 * Every fallback pulls the entry's own pinned source by digest.
 */
export const fallbackPolicy = ({
  image,
  required: mirrorIsRequired,
  loginPresent,
  base,
}: {
  image: MirrorImage | undefined;
  required: boolean;
  loginPresent: boolean;
  base: readonly MirrorImage[] | undefined;
}):
  | "fallback"
  | "upstream-fallback"
  | "unauthenticated-fallback"
  | "new-family"
  | "fail" => {
  if (!mirrorIsRequired) {
    return "fallback";
  }
  if (image?.upstream === undefined) {
    return "fail";
  }
  if (image.upstream !== "docker-hub") {
    return "upstream-fallback";
  }
  if (!loginPresent) {
    return "unauthenticated-fallback";
  }
  return newImageFamily(image, base) ? "new-family" : "fail";
};

const FALLBACK_WARNINGS = {
  "new-family": "ci-mirror-new-image",
  "upstream-fallback": "ci-mirror-upstream-fallback",
  "unauthenticated-fallback": "ci-mirror-unauthenticated-fallback",
} as const;

/**
 * One line per lookup, so a run's lookups can be checked against the
 * reviewed caller table (scripts/ci-mirror-callers.json).
 */
const logLookup = (mirror: string, login: boolean, decision: string) => {
  const image = imageFor(mirror);
  process.stderr.write(
    `ci-mirror-lookup ${JSON.stringify({
      workflow: process.env["GITHUB_WORKFLOW_REF"] ?? "",
      job: process.env["GITHUB_JOB"] ?? "",
      image: image?.name ?? mirror,
      upstream: image?.upstream ?? "undeclared",
      login,
      decision,
    })}\n`,
  );
};

/** Whether this run may pull this image from upstream when the mirror fails. */
const fallbackAllowed = async (mirror: string) => {
  const image = imageFor(mirror);
  const loginPresent = mirrorLoginPresent(readDockerConfig());
  // Only an authenticated Docker Hub decision depends on the base list.
  const base =
    required && loginPresent && image?.upstream === "docker-hub"
      ? await readBase()
      : undefined;
  const policy = fallbackPolicy({ image, required, loginPresent, base });
  logLookup(mirror, loginPresent, policy);
  if (image !== undefined && policy !== "fail" && policy !== "fallback") {
    process.stderr.write(
      `::warning title=${FALLBACK_WARNINGS[policy]}::${annotation(
        `${image.name} (${image.upstream}) is not served by the CI mirror in this merge group (${policy}); pulling ${image.source} by digest`,
      )}\n`,
    );
  }
  return policy !== "fail";
};

const inspectWithDocker = async (reference: string) => {
  const child = Bun.spawn(
    ["docker", "buildx", "imagetools", "inspect", reference],
    { stdout: "ignore", stderr: "pipe" },
  );
  const detail = await new Response(child.stderr).text();
  return { ok: (await child.exited) === 0, detail };
};

const readEvent = (): unknown => {
  const eventPath = process.env["GITHUB_EVENT_PATH"];
  if (!eventPath) {
    return undefined;
  }
  try {
    return JSON.parse(readFileSync(eventPath, "utf-8"));
  } catch {
    return undefined;
  }
};

const required = mirrorRequired(process.env["GITHUB_EVENT_NAME"]);

const mirrorAvailable = async (reference: string) => {
  const lookup = await inspectMirror(reference, inspectWithDocker, Bun.sleep);
  if (lookup.state === "available") {
    logLookup(reference, mirrorLoginPresent(readDockerConfig()), "mirror");
    return true;
  }
  const fallback = mirrorFallback({
    reference,
    lookup,
    required: !(await fallbackAllowed(reference)),
  });
  // Stdout carries the resolved references; annotations go to stderr.
  process.stderr.write(`${fallback.message}\n`);
  if (fallback.fail) {
    process.exit(1);
  }
  return false;
};

/**
 * Dockerfile stages a trusted build takes from a private registry copy instead
 * of building them. Forks and builds outside CI build the stage as written.
 * The OCR models stage downloads the same files that
 * .github/workflows/publish-ocr-models.yml packed into this image.
 */
const TRUSTED_STAGE_IMAGES: Record<string, Record<string, string>> = {
  "apps/api/Dockerfile": {
    "ocr-models":
      "ghcr.io/stella/ocr-models@sha256:d4f3491cd4afd36b13d8a768964075971ce991667a5fb0f0de219495bef255ce",
  },
};

const stageImageAvailable = async (stage: string, reference: string) => {
  const child = Bun.spawn(
    ["docker", "buildx", "imagetools", "inspect", reference],
    { stdout: "ignore", stderr: "ignore" },
  );
  const available = (await child.exited) === 0;
  if (!available) {
    process.stderr.write(
      `Stage image unavailable: ${reference}; building the ${stage} stage\n`,
    );
  }
  return available;
};

export const dockerfileImages = (text: string) => [
  ...new Set(
    text.split("\n").flatMap((line) => {
      const tokens = line.trim().split(/\s+/u);
      if (tokens.at(0)?.toUpperCase() !== "FROM") {
        return [];
      }
      let imageIndex = 1;
      while (tokens.at(imageIndex)?.startsWith("--")) {
        imageIndex += tokens.at(imageIndex)?.includes("=") ? 1 : 2;
      }
      const image = tokens.at(imageIndex);
      return image?.includes("@sha256:") ? [image] : [];
    }),
  ),
];

export const compareProductMirrorReferences = async (
  root: string,
  files: readonly string[],
) => {
  const problems: string[] = [];
  for (const file of files) {
    if (
      file.startsWith(".github/") ||
      file.startsWith("scripts/ci-") ||
      file.startsWith(".git/") ||
      file.includes("node_modules/") ||
      file.includes(".venv/") ||
      file.includes(".turbo/") ||
      file.includes("dist/")
    ) {
      continue;
    }
    if (
      !/\.(?:yml|yaml|ts|sh|txt|md|json)$/u.test(file) &&
      !file.endsWith("Dockerfile")
    ) {
      continue;
    }
    if (
      (await Bun.file(path.join(root, file)).text()).includes(
        "ghcr.io/stella/ci-mirror/",
      )
    ) {
      problems.push(`Product file references a CI mirror: ${file}`);
    }
  }
  return problems;
};

export const compareMirrorImages = (
  references: readonly string[],
  images: readonly MirrorImage[],
): string[] => {
  const problems: string[] = [];
  const sources = new Set<string>();
  const names = new Set<string>();
  for (const { source, name, upstream } of images) {
    if (
      upstream !== undefined &&
      UPSTREAM_REGISTRIES.get(upstream) !==
        repositoryIdentity(source)?.split("/").at(0)
    ) {
      problems.push(
        `Mirror source ${source} is not from its declared upstream ${upstream}`,
      );
    }
    if (
      !SOURCE_PATTERN.test(source) ||
      DOCKER_HUB_ALIASES.has(source.slice(0, source.indexOf("/"))) ||
      canonicalImage(source) !== source ||
      !needsMirror(source)
    ) {
      problems.push(`Invalid mirror source: ${source}`);
    }
    if (!/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/u.test(name)) {
      problems.push(`Invalid mirror name: ${name}`);
    }
    if (sources.has(source)) {
      problems.push(`Duplicate mirror source: ${source}`);
    }
    if (names.has(name)) {
      problems.push(`Duplicate mirror name: ${name}`);
    }
    sources.add(source);
    names.add(name);
  }
  for (const source of references) {
    if (!sources.has(source)) {
      problems.push(`Missing mirror source: ${source}`);
    }
  }
  for (const source of sources) {
    if (!references.includes(source)) {
      problems.push(`Unused mirror source: ${source}`);
    }
  }
  return problems;
};

/** Validates a pin list on its own: entries, spellings, names, duplicates. */
export const validateInventory = (images: readonly MirrorImage[]) =>
  compareMirrorImages(
    images.map(({ source }) => source),
    images,
  );

export const composeImageOverrides = async (
  text: string,
  resolve: (reference: string) => Promise<string>,
  root: string,
) => {
  const document: unknown = Bun.YAML.parse(text);
  assert.ok(
    typeof document === "object" &&
      document !== null &&
      "services" in document &&
      typeof document.services === "object" &&
      document.services !== null,
    "Compose services are required",
  );
  const services = new Map<
    string,
    { image?: string; build?: { additional_contexts: Record<string, string> } }
  >();
  for (const [name, service] of Object.entries(document.services)) {
    if (typeof service !== "object" || service === null) {
      continue;
    }
    const override: {
      image?: string;
      build?: { additional_contexts: Record<string, string> };
    } = {};
    if ("image" in service && typeof service.image === "string") {
      const image = await resolve(service.image);
      if (image !== service.image) {
        override.image = image;
      }
    }
    if (
      "build" in service &&
      typeof service.build === "object" &&
      service.build !== null &&
      "dockerfile" in service.build &&
      typeof service.build.dockerfile === "string"
    ) {
      const context =
        "context" in service.build && typeof service.build.context === "string"
          ? service.build.context
          : ".";
      const images = dockerfileImages(
        await Bun.file(
          path.resolve(root, context, service.build.dockerfile),
        ).text(),
      );
      const additional_contexts = new Map<string, string>();
      for (const image of images) {
        const resolved = await resolve(image);
        if (resolved !== image) {
          additional_contexts.set(image, `docker-image://${resolved}`);
        }
      }
      if (additional_contexts.size) {
        override.build = {
          additional_contexts: Object.fromEntries(additional_contexts),
        };
      }
    }
    if (Object.keys(override).length) {
      services.set(name, override);
    }
  }
  return { services: Object.fromEntries(services) };
};

if (import.meta.main) {
  const root = path.resolve(import.meta.dir, "..");
  const args = process.argv.slice(2);
  const mode = args.at(0);
  const enabled = process.env["CI_IMAGE_MIRROR_ENABLED"] === "true";
  // Every mode reads this pin list; none resolves through an invalid one.
  const invalid = validateInventory(mirrorImages);
  if (invalid.length > 0) {
    process.stderr.write(
      `${invalid.map((problem) => `::error title=ci-mirror-inventory::${annotation(problem)}`).join("\n")}\n`,
    );
    process.exit(1);
  }
  const resolve = async (reference: string) =>
    resolveImageReference({
      reference,
      enabled,
      available: mirrorAvailable,
      disabled: async (mirror) => {
        const outcome = disabledMirror({
          reference: mirror,
          required: !(await fallbackAllowed(mirror)),
        });
        process.stderr.write(`${outcome.message}\n`);
        if (outcome.fail) {
          process.exit(1);
        }
      },
    });
  if (mode === "--image") {
    const reference = args.at(1);
    assert.ok(reference, "An image reference is required");
    process.stdout.write(`${await resolve(reference)}\n`);
  } else if (mode === "--compose") {
    const file = args.at(1);
    assert.ok(file, "A Compose file is required");
    process.stdout.write(
      `${JSON.stringify(await composeImageOverrides(await Bun.file(file).text(), resolve, path.dirname(path.resolve(file))))}\n`,
    );
  } else if (mode === "--resolve") {
    const lines = await Promise.all(
      mirrorImages.map(
        async ({ source, name }) => `${name}=${await resolve(source)}\n`,
      ),
    );
    process.stdout.write(lines.join(""));
  } else if (
    mode === "--build-contexts" ||
    mode === "--build" ||
    mode === "--pull"
  ) {
    const file = args.at(1);
    assert.ok(file, "A Dockerfile path is required");
    const images = dockerfileImages(await Bun.file(file).text());
    const contexts: string[] = [];
    for (const image of images) {
      const resolved = await resolve(image);
      if (mode === "--pull") {
        const child = Bun.spawn(
          [
            "bash",
            path.join(import.meta.dir, "retry.sh"),
            "docker",
            "pull",
            resolved,
          ],
          {
            stdout: "inherit",
            stderr: "inherit",
          },
        );
        const status = await child.exited;
        if (status !== 0) {
          process.exit(childExitStatus(child));
        }
      } else if (resolved !== image) {
        contexts.push(`${image}=docker-image://${resolved}`);
      }
    }
    if (enabled && mode !== "--pull") {
      const stages = TRUSTED_STAGE_IMAGES[path.normalize(file)] ?? {};
      for (const [stage, reference] of Object.entries(stages)) {
        if (await stageImageAvailable(stage, reference)) {
          contexts.push(`${stage}=docker-image://${reference}`);
        }
      }
    }
    if (mode === "--build-contexts") {
      process.stdout.write(contexts.length ? `${contexts.join("\n")}\n` : "");
    } else if (mode === "--build") {
      const separator = args.indexOf("--");
      assert.ok(separator !== -1, "Build arguments must follow --");
      const child = Bun.spawn(
        [
          "docker",
          "buildx",
          "build",
          "--load",
          ...contexts.flatMap((context) => ["--build-context", context]),
          ...args.slice(separator + 1),
        ],
        { stdout: "inherit", stderr: "inherit" },
      );
      await child.exited;
      process.exit(childExitStatus(child));
    }
  } else if (mode === "--list" && args.at(1) !== undefined) {
    // An unreviewed pin list: main's list is the allowlist and the limits
    // bound one run. Only the digests main does not have are listed.
    const { images, problems } = branchPins(
      await Bun.file(args.at(1) ?? "").text(),
      mirrorImages,
    );
    if (problems.length > 0) {
      process.stderr.write(
        `${problems.map((problem) => `::error title=ci-mirror-refused::${annotation(problem)}`).join("\n")}\n`,
      );
      process.exit(1);
    }
    for (const { source, name } of images) {
      process.stdout.write(`${source}\t${name}\n`);
    }
  } else {
    const references = await collectImageReferences(root);
    const problems = compareMirrorImages(
      mirrorImages.map(({ source }) => source),
      mirrorImages,
    );
    problems.push(...compareCiMirrorReferences(references, mirrorImages));
    if (mode !== "--list") {
      const tracked = Bun.spawn(["git", "ls-files", "-z"], {
        cwd: root,
        stdout: "pipe",
        stderr: "inherit",
      });
      const files = (await new Response(tracked.stdout).text())
        .split("\0")
        .filter(Boolean);
      if ((await tracked.exited) !== 0) {
        process.exit(1);
      }
      problems.push(...(await compareProductMirrorReferences(root, files)));
    }
    if (problems.length > 0) {
      process.stderr.write(`${problems.join("\n")}\n`);
      process.exit(1);
    }
    if (args.includes("--list")) {
      for (const { source, name } of mirrorImages) {
        process.stdout.write(`${source}\t${name}\n`);
      }
    }
  }
}
