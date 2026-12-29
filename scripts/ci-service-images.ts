import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  isPathStrictlyInside,
  repoRelativePath,
} from "../packages/portable-path/src/index";
import { childExitStatus } from "../packages/scripts/src/child-exit-status";
import { trackedPaths } from "../packages/scripts/src/git-tracked-paths.ts";
import mirrorImages from "./ci-service-images.json" with { type: "json" };
import {
  IMAGE_PULL_SCHEDULE,
  LARGE_IMAGE_PULL_SCHEDULE,
  PULL_CACHE_CHECK_MS,
  type PullSchedule,
  pullScheduleBudgetMs,
  retryRegistryOperation,
} from "./registry-retry";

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

type MirrorImage = { source: string; name: string };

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
  typeof entry.name === "string";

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
  disabled?: (mirror: string) => void;
  /** Called for a reference the inventory does not list. */
  unlisted?: (reference: string) => void;
};

/**
 * Mirror first: an inventory image resolves to its CI mirror copy when the
 * mirror serves it, and to its own pinned source otherwise. A reference the
 * inventory does not list passes through unchanged (the static inventory
 * check keeps CI references listed).
 */
export const resolveImageReference = async ({
  reference,
  enabled,
  available,
  disabled,
  unlisted,
}: ResolveImageOptions) => {
  const image = inventoryEntry(reference);
  // Only the entry being resolved is validated here; the whole inventory is
  // validated by the static check. An invalid entry is not used for the
  // mirror, and its reference passes through as on main.
  if (!image || validateInventory([image]).length > 0) {
    unlisted?.(reference);
    return reference;
  }
  if (!enabled) {
    disabled?.(mirrorImageReference(image));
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

/**
 * The whole lookup, retries and waits included, ends within this time, so the
 * fallback always has the rest of the step's time.
 */
export const MIRROR_LOOKUP_DEADLINE_MS = 45_000;

/** Removes anything credential-like from registry output before it is logged. */
export const redactDiagnostic = (text: string) =>
  text
    .replaceAll(/:\/\/[^\s/@]+@/gu, "://***@")
    .replaceAll(/\b(bearer|basic)\s+\S+/giu, "$1 ***")
    .replaceAll(
      /\b(token|password|passwd|secret|authorization|auth)(["']?\s*[:=]\s*)\S+/giu,
      "$1$2***",
    )
    .replaceAll(/\b(?:gh[opsur]_|github_pat_)[\w]+/gu, "***")
    // Long opaque strings, except digests (hexadecimal).
    .replaceAll(/\b(?![a-f0-9]{40,}\b)[\w+/=-]{40,}\b/gu, "***");

export const inspectMirror = async (
  reference: string,
  inspect: (reference: string, timeoutMs: number) => Promise<InspectResult>,
  wait: (milliseconds: number) => Promise<void>,
  {
    delays = MIRROR_RETRY_DELAYS_MS,
    deadlineMs = MIRROR_LOOKUP_DEADLINE_MS,
    now = Date.now,
  }: {
    delays?: readonly number[];
    deadlineMs?: number;
    now?: () => number;
  } = {},
): Promise<MirrorLookup> => {
  const end = now() + deadlineMs;
  for (let attempt = 0; ; attempt += 1) {
    const remaining = end - now();
    if (remaining <= 0) {
      return { state: "unreachable", detail: "mirror lookup deadline reached" };
    }
    const result = await inspect(reference, remaining);
    if (result.ok) {
      return { state: "available", detail: "" };
    }
    const detail = redactDiagnostic(
      result.detail
        .split("\n")
        .map((line) => line.trim())
        .findLast(Boolean)
        ?.slice(0, 300) ?? "no registry output",
    );
    if (/\bnot found\b/iu.test(detail)) {
      return { state: "absent", detail };
    }
    const delay = delays.at(attempt);
    if (delay === undefined || delay >= end - now()) {
      return { state: "unreachable", detail };
    }
    await wait(delay);
  }
};

const annotation = (text: string) =>
  text.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");

/** The visible warning for a lookup that falls back to the pinned source. */
export const fallbackWarning = (reference: string, lookup: MirrorLookup) =>
  `::warning title=ci-mirror-fallback::${annotation(
    `CI mirror ${lookup.state} (${lookup.detail}): ${reference}; using the pinned upstream image`,
  )}`;

export type LookupDecision =
  "mirror" | "fallback" | "disabled" | "not-in-inventory";

/**
 * One line per lookup on stderr (stdout carries the resolved references), so
 * scripts/ci-mirror-summary.ts can count, per job, how often the mirror
 * served an image and how often its pinned source was pulled instead.
 */
export const lookupLine = (fields: {
  workflow: string;
  job: string;
  image: string;
  decision: LookupDecision;
  reason?: string;
}) => `ci-mirror-lookup ${JSON.stringify(fields)}`;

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
 * mirrors keeps its names. A new image family is not copied: it is pulled
 * from its pinned source until the push trigger mirrors it after merge.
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
  const images = inventory.map(({ source, name }) => ({ source, name }));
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
  // mirrored before review; the push trigger mirrors it once merged.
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

/** The inventory entry a pinned reference names, in any accepted spelling. */
export const inventoryEntry = (reference: string) =>
  mirrorImages.find(({ source }) => source === canonicalImage(reference));

const logLookup = (
  image: string,
  decision: LookupDecision,
  reason?: string,
) => {
  process.stderr.write(
    `${lookupLine({
      workflow: process.env["GITHUB_WORKFLOW_REF"] ?? "",
      job: process.env["GITHUB_JOB"] ?? "",
      image,
      decision,
      ...(reason === undefined ? {} : { reason }),
    })}\n`,
  );
};

const inspectWithDocker = async (reference: string, timeoutMs: number) => {
  const child = Bun.spawn(
    ["docker", "buildx", "imagetools", "inspect", reference],
    {
      stdout: "ignore",
      stderr: "pipe",
      timeout: timeoutMs,
      killSignal: "SIGKILL",
    },
  );
  const detail = await new Response(child.stderr).text();
  const exited = await child.exited;
  return {
    ok: exited === 0 && child.signalCode === null,
    detail:
      child.signalCode === null ? detail : "mirror lookup deadline reached",
  };
};

const mirrorAvailable = async (reference: string, deadlineMs?: number) => {
  const lookup = await inspectMirror(
    reference,
    inspectWithDocker,
    Bun.sleep,
    deadlineMs === undefined ? {} : { deadlineMs },
  );
  if (lookup.state === "available") {
    logLookup(reference, "mirror");
    return true;
  }
  logLookup(reference, "fallback", lookup.state);
  process.stderr.write(`${fallbackWarning(reference, lookup)}\n`);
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

const trustedStageImages = (file: string) =>
  TRUSTED_STAGE_IMAGES[repoRelativePath(process.cwd(), path.resolve(file))] ??
  {};

// The inventory pulls of the release smoke step bound their mirror lookup so
// the lookup and the pull schedule fit inside that step.
const SMOKE_MIRROR_LOOKUP_MS = 10_000;

const IMAGE_PULL_BUDGET_MS = pullScheduleBudgetMs(IMAGE_PULL_SCHEDULE);
const LARGE_IMAGE_PULL_BUDGET_MS = pullScheduleBudgetMs(
  LARGE_IMAGE_PULL_SCHEDULE,
);

/**
 * The trusted stage images a build of this Dockerfile (repository-relative)
 * pulls one after another; for a path that cannot be read statically, the
 * most any Dockerfile has.
 */
export const trustedStageCount = (dockerfile: string | undefined): number => {
  if (dockerfile === undefined) {
    let count = 0;
    for (const stages of Object.values(TRUSTED_STAGE_IMAGES)) {
      count = Math.max(count, Object.keys(stages).length);
    }
    return count;
  }
  return Object.hasOwn(TRUSTED_STAGE_IMAGES, dockerfile)
    ? Object.keys(TRUSTED_STAGE_IMAGES[dockerfile] ?? {}).length
    : 0;
};

/** A build's network work: its base images, then each trusted stage. */
export const buildBudgetMs = (dockerfile: string | undefined): number =>
  MIRROR_LOOKUP_DEADLINE_MS +
  (1 + trustedStageCount(dockerfile)) * IMAGE_PULL_BUDGET_MS;

/**
 * The longest the network work of each mode runs: its mirror lookups, which
 * run in parallel, then its pulls, also in parallel, then (for builds) the
 * trusted stage images, one after another (buildBudgetMs counts them per
 * Dockerfile; the values here assume the most). Building is not counted.
 * A step that runs one of these modes declares a timeout of more than this,
 * as scripts/check-ci-network-steps.ts checks, so the retries always finish
 * before the step is cancelled. Modes missing here reach no network.
 */
export const IMAGE_MODE_BUDGET_MS = {
  "--image": MIRROR_LOOKUP_DEADLINE_MS,
  "--compose": MIRROR_LOOKUP_DEADLINE_MS,
  "--resolve": MIRROR_LOOKUP_DEADLINE_MS,
  "--pull": MIRROR_LOOKUP_DEADLINE_MS + IMAGE_PULL_BUDGET_MS,
  "--pull-compose": MIRROR_LOOKUP_DEADLINE_MS + IMAGE_PULL_BUDGET_MS,
  "--pull-images": MIRROR_LOOKUP_DEADLINE_MS + IMAGE_PULL_BUDGET_MS,
  "--pull-local-images": IMAGE_PULL_BUDGET_MS,
  "--pull-stage-images": IMAGE_PULL_BUDGET_MS,
  "--pull-large-image": LARGE_IMAGE_PULL_BUDGET_MS,
  "--pull-inventory": SMOKE_MIRROR_LOOKUP_MS + IMAGE_PULL_BUDGET_MS,
  "--pull-large-inventory": SMOKE_MIRROR_LOOKUP_MS + LARGE_IMAGE_PULL_BUDGET_MS,
  "--build": buildBudgetMs(undefined),
  "--build-contexts": buildBudgetMs(undefined),
} as const satisfies Record<`--${string}`, number>;

/** Modes that read only local files. */
export const LOCAL_IMAGE_MODES = ["--sync-sources", "--list"] as const;

type PullAttempt =
  | { kind: "pulled" }
  | { kind: "manifest-unknown" }
  | { kind: "not-found" }
  | { kind: "authentication" }
  | { kind: "rate-limited" }
  | { kind: "timeout" }
  | { kind: "unavailable" };

export const classifyPullFailure = (detail: string): PullAttempt => {
  if (
    /\b(?:unauthorized|authentication required|access denied|denied|401 Unauthorized|403 Forbidden)\b/iu.test(
      detail,
    )
  ) {
    return { kind: "authentication" };
  }
  if (/toomanyrequests:.*pull rate limit/iu.test(detail)) {
    return { kind: "rate-limited" };
  }
  if (
    /(?:status(?: code)?[: ]+|^|\s)(?:429|5[0-9]{2})\s+[a-z]|too many requests|toomanyrequests/iu.test(
      detail,
    )
  ) {
    return { kind: "unavailable" };
  }
  if (/\bmanifest unknown\b/iu.test(detail)) {
    return { kind: "manifest-unknown" };
  }
  if (/\bnot found\s*$/iu.test(detail)) {
    return { kind: "not-found" };
  }
  return { kind: "unavailable" };
};

type PullResult =
  | { kind: "pulled" }
  | { kind: "digest-missing" }
  | { kind: "registry-authentication" }
  | { kind: "registry-unavailable"; lastFailure: PullAttempt["kind"] };

/** A bare 404 can mask a transient registry or authorization failure. */
export const pullPinnedImage = async (
  attemptPull: (timeoutMs: number, attempt: number) => Promise<PullAttempt>,
  wait: (delayMs: number) => Promise<void>,
  schedule: PullSchedule = IMAGE_PULL_SCHEDULE,
): Promise<PullResult> => {
  assert.equal(
    schedule.backoffMs.length,
    schedule.attemptTimeoutsMs.length - 1,
    "A pull schedule waits once between each pair of attempts",
  );
  const failures: PullAttempt["kind"][] = [];
  const result = await retryRegistryOperation({
    attempt: async (index) => {
      const timeout = schedule.attemptTimeoutsMs[index];
      assert.ok(timeout !== undefined, "Every attempt has its own bound");
      const current = await attemptPull(timeout, index);
      failures.push(current.kind);
      return current;
    },
    wait,
    shouldRetry: ({ kind }) => kind !== "pulled",
    backoffMs: schedule.backoffMs,
  });
  if (result.kind === "pulled") {
    return result;
  }
  if (failures.slice(-2).every((kind) => kind === "manifest-unknown")) {
    return { kind: "digest-missing" };
  }
  if (failures.slice(-2).every((kind) => kind === "authentication")) {
    return { kind: "registry-authentication" };
  }
  return {
    kind: "registry-unavailable",
    lastFailure: failures.at(-1) ?? "unavailable",
  };
};

const dockerCommand = async (args: string[], timeout: number) => {
  const child = Bun.spawn(["docker", ...args], {
    stdout: "pipe",
    stderr: "pipe",
    timeout,
    killSignal: "SIGKILL",
  });
  const [status, output, detail] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return {
    ok: status === 0,
    timedOut: child.signalCode !== null,
    output,
    detail,
  };
};

/**
 * How far an ended pull came, from the lines `docker pull` printed until then.
 * It only informs: slow downloads and slow unpacking look the same otherwise.
 */
export const describePullProgress = (output: string): string => {
  const layers = new Map<string, string>();
  for (const [, layer, state] of output.matchAll(
    /^([0-9a-f]{12}): (.+?)\r?$/gmu,
  )) {
    if (layer !== undefined && state !== undefined) {
      layers.set(layer, state);
    }
  }
  const states = [...layers.values()];
  const unpacked = states.filter((state) =>
    ["Pull complete", "Already exists"].includes(state),
  ).length;
  const downloaded =
    unpacked + states.filter((state) => state === "Download complete").length;
  return layers.size === 0
    ? "no layer list yet"
    : `${downloaded} of ${layers.size} layers downloaded, ${unpacked} unpacked`;
};

/** One pull within its time. An ended one also says how far it came. */
export const pullOnce = async (
  reference: string,
  timeoutMs: number,
): Promise<PullAttempt> => {
  const pull = await dockerCommand(["pull", reference], timeoutMs);
  if (pull.ok) {
    return { kind: "pulled" };
  }
  if (!pull.timedOut) {
    return classifyPullFailure(pull.detail);
  }
  process.stderr.write(
    `Pull of ${reference} ended after ${timeoutMs / 1000} s: ${describePullProgress(pull.output)}\n`,
  );
  return { kind: "timeout" };
};

const isPinnedReference = (reference: string) =>
  /^[a-z0-9][a-zA-Z0-9._:/-]*@sha256:[a-f0-9]{64}$/u.test(reference);

const sourceForMirror = (reference: string) =>
  mirrorImages.find((image) => mirrorImageReference(image) === reference)
    ?.source ?? reference;

/**
 * CI_IMAGE_PULL_WAIT_SCALE shortens the waits between pull attempts (tests
 * set 0). It cannot lengthen them, so the schedule's budget stays an upper
 * bound for the step timeouts checked against it.
 */
const pullWaitScale = (): number => {
  const raw = process.env["CI_IMAGE_PULL_WAIT_SCALE"];
  if (raw === undefined) {
    return 1;
  }
  const scale = Number(raw);
  assert.ok(
    raw.trim() !== "" && scale >= 0 && scale <= 1,
    `CI_IMAGE_PULL_WAIT_SCALE must be a number from 0 to 1, got '${raw}'`,
  );
  return scale;
};

/** Failures in which a registry speaks for itself, unlike an outage. */
const MIRROR_ANSWERS: ReadonlySet<PullAttempt["kind"]> = new Set([
  "manifest-unknown",
  "not-found",
  "authentication",
]);

const pullImage = async (
  reference: string,
  source = reference,
  {
    schedule = IMAGE_PULL_SCHEDULE,
    allowLocalTags = false,
  }: { schedule?: PullSchedule; allowLocalTags?: boolean } = {},
) => {
  const pinned = isPinnedReference(reference);
  if (allowLocalTags && !pinned) {
    assert.match(
      reference,
      /^[a-z0-9][a-zA-Z0-9._:/-]*$/u,
      "Invalid local image reference",
    );
    assert.equal(
      source,
      reference,
      "Local image tags do not have a mirror fallback",
    );
  } else {
    assert.ok(
      pinned && isPinnedReference(source),
      "Expected a digest-pinned image",
    );
    assert.equal(
      reference.split("@").at(-1),
      source.split("@").at(-1),
      "Source and mirror digests must match",
    );
  }
  let selected = reference;
  // Once the mirror answers for itself (the digest is missing there, or it
  // refuses the credentials), later attempts belong to the source.
  let mirrorAnswered = false;
  const result = await pullPinnedImage(
    async (timeout, attempt) => {
      // Otherwise alternate the mirror and the source, so an outage of one
      // registry never spends every attempt.
      selected = mirrorAnswered || attempt % 2 === 1 ? source : reference;
      const cached = await dockerCommand(
        ["image", "inspect", selected],
        PULL_CACHE_CHECK_MS,
      );
      if (cached.ok) {
        return { kind: "pulled" };
      }
      process.stderr.write(
        `Pulling ${pinned ? "pinned " : ""}image ${selected} (attempt ${attempt + 1})\n`,
      );
      const failure = await pullOnce(selected, timeout);
      if (selected === reference && MIRROR_ANSWERS.has(failure.kind)) {
        mirrorAnswered = true;
      }
      return failure;
    },
    async (delayMs) => Bun.sleep(delayMs * pullWaitScale()),
    schedule,
  );
  switch (result.kind) {
    case "pulled":
      return selected;
    case "digest-missing":
      process.stderr.write(
        pinned
          ? `::error title=digest-missing::Pinned image digest missing: ${selected}\n`
          : `::error title=image-tag-missing::Local override image tag missing: ${selected}\n`,
      );
      break;
    case "registry-authentication":
      process.stderr.write(
        `::error title=registry-authentication::Registry authentication failed for ${selected}\n`,
      );
      break;
    case "registry-unavailable":
      process.stderr.write(
        `::error title=registry-unavailable::Registry unavailable for ${selected} (last pull: ${result.lastFailure})\n`,
      );
      break;
  }
  return null;
};

const materializeStageImage = async (stage: string, reference: string) => {
  if (!(await pullImage(reference))) {
    process.exit(1);
  }
  const directory = mkdtempSync(
    path.join(process.env["RUNNER_TEMP"] ?? tmpdir(), `stella-${stage}-`),
  );
  // The scratch image has no command. Create a stopped container solely to
  // copy its files into a local named context for any Buildx driver/platform.
  const container = await dockerCommand(
    ["create", "--pull=never", reference, "/unused"],
    10_000,
  );
  const id = container.output.trim();
  assert.ok(
    container.ok && /^[a-f0-9]{64}$/u.test(id),
    `Cannot create local context for ${stage}`,
  );
  try {
    const copy = await dockerCommand(["cp", `${id}:/.`, directory], 15_000);
    assert.ok(copy.ok, `Cannot copy local context for ${stage}`);
    const entries = readdirSync(directory, { withFileTypes: true });
    const modelFiles = entries.filter(
      (entry) => entry.isFile() && entry.name.endsWith(".onnx"),
    );
    assert.ok(
      modelFiles.length > 0,
      `No models in the local context for ${stage}`,
    );
    for (const entry of entries) {
      if (!modelFiles.includes(entry)) {
        rmSync(path.join(directory, entry.name), {
          recursive: true,
          force: true,
        });
      }
    }
  } finally {
    const removed = await dockerCommand(["rm", id], 10_000);
    assert.ok(removed.ok, `Cannot remove temporary container for ${stage}`);
  }
  return directory;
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
  for (const { source, name } of images) {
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

/** The inventory file, relative to the repository root. */
export const INVENTORY_FILE = "scripts/ci-service-images.json";

// A tag with its numbers folded: two pins of one repository (`26.14.0-slim`,
// `26.13.1-bookworm-slim`) keep their own variant across a version bump.
const tagShape = (source: string) => {
  const tagged = source.slice(0, source.indexOf("@"));
  return tagged.slice(tagged.lastIndexOf(":") + 1).replaceAll(/\d+/gu, "0");
};

type SourceChange = { name: string; from: string; to: string };

/**
 * Moves inventory entries to the pins the reachable references now use, as a
 * Dependabot Docker or Compose bump leaves them. An entry takes a new pin of
 * its own repository only when no reachable reference still uses its current
 * pin, so no used entry is dropped. A reference with no unused entry of its
 * repository (a new image family, or a second pin of one repository) gets no
 * invented entry: it is a problem, left to a reviewed edit. Each change
 * replaces one source string, so the file keeps its formatting.
 */
export const syncInventorySources = (
  text: string,
  references: readonly string[],
): { text: string; changes: SourceChange[]; problems: string[] } => {
  const refuse = (problem: string) => ({
    text,
    changes: [],
    problems: [problem],
  });
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return refuse(`${INVENTORY_FILE} is not valid JSON`);
  }
  const items: unknown[] = Array.isArray(parsed) ? parsed : [];
  const entries = items.filter(isMirrorImage);
  if (!Array.isArray(parsed) || entries.length !== items.length) {
    return refuse(`${INVENTORY_FILE} must list source and name strings`);
  }
  const images = entries.map(({ source, name }) => ({ source, name }));
  const invalid = validateInventory(images);
  if (invalid.length > 0) {
    return { text, changes: [], problems: invalid };
  }
  const used = new Set(
    images
      .filter(
        (image) =>
          references.includes(image.source) ||
          references.includes(mirrorImageReference(image)),
      )
      .map(({ name }) => name),
  );
  const listed = new Set(
    images.flatMap((image) => [image.source, mirrorImageReference(image)]),
  );
  const problems: string[] = [];
  const bumps = new Map<string, string[]>();
  for (const reference of references.filter(
    (candidate) => !listed.has(canonicalImage(candidate)),
  )) {
    const source = canonicalImage(reference);
    const identity = repositoryIdentity(source);
    if (identity === undefined) {
      problems.push(
        `${reference} is not pinned to a tag and digest; pin it before syncing ${INVENTORY_FILE}`,
      );
      continue;
    }
    bumps.set(identity, [...(bumps.get(identity) ?? []), source]);
  }
  const changes: SourceChange[] = [];
  for (const [identity, sources] of bumps) {
    const family = images.filter(
      ({ source }) => repositoryIdentity(source) === identity,
    );
    if (family.length === 0) {
      problems.push(
        `No ${INVENTORY_FILE} entry copies ${identity} (${sources.join(", ")}); a new image family is added by hand and reviewed before it is mirrored`,
      );
      continue;
    }
    const unused = family.filter(({ name }) => !used.has(name));
    for (const source of sources) {
      // A repository with one entry has one pin, whatever its tag says. With
      // more entries, each keeps its tag variant: an unused entry of another
      // variant (a stale one, which the static check does not report) is
      // never re-pinned to it.
      const candidates =
        family.length === 1
          ? unused
          : unused.filter(
              (image) => tagShape(image.source) === tagShape(source),
            );
      const entry = candidates.length === 1 ? candidates.at(0) : undefined;
      if (entry === undefined) {
        const names = (group: readonly MirrorImage[]) =>
          group.map(({ name }) => name).join(", ");
        if (unused.length === 0) {
          problems.push(
            `${source}: every ${INVENTORY_FILE} entry of ${identity} (${names(family)}) is still referenced; a second pin of one repository needs its own entry, added by hand`,
          );
        } else if (candidates.length === 0) {
          problems.push(
            `${source}: no unused ${INVENTORY_FILE} entry of ${identity} has its tag variant (unused: ${names(unused)}); edit the inventory by hand`,
          );
        } else {
          problems.push(
            `${source}: cannot tell which unused ${INVENTORY_FILE} entry of ${identity} it replaces (${names(candidates)}); edit the inventory by hand`,
          );
        }
        continue;
      }
      unused.splice(unused.indexOf(entry), 1);
      changes.push({ name: entry.name, from: entry.source, to: source });
    }
  }
  if (problems.length > 0) {
    return { text, changes: [], problems };
  }
  let next = text;
  for (const { from, to } of changes) {
    const quoted = JSON.stringify(from);
    assert.equal(
      next.split(quoted).length,
      2,
      `${from} must appear once in ${INVENTORY_FILE}`,
    );
    next = next.replace(quoted, () => JSON.stringify(to));
  }
  const synced = images.map(({ source, name }) => ({
    source: changes.find((change) => change.name === name)?.to ?? source,
    name,
  }));
  // Only the replaced sources differ from the file as it was read.
  assert.deepEqual(
    JSON.parse(next),
    entries.map((entry, index) => ({ ...entry, ...synced[index] })),
  );
  // The synced list must pass the static check and keep main's name and
  // repository mapping, so the mirror run admits each new pin (branchPins).
  const remaining = [
    ...validateInventory(synced),
    ...mappingProblems(synced, images),
    ...compareCiMirrorReferences(references, synced),
  ];
  return remaining.length > 0
    ? { text, changes: [], problems: remaining }
    : { text: next, changes, problems: [] };
};

/** Syncs the inventory file under root with the references reachable there. */
export const syncInventoryFile = async (root: string) => {
  const file = path.join(root, INVENTORY_FILE);
  const text = await Bun.file(file).text();
  const result = syncInventorySources(text, await collectImageReferences(root));
  if (result.problems.length === 0 && result.text !== text) {
    await Bun.write(file, result.text);
  }
  return result;
};

export const planComposeImages = async ({
  text,
  resolve,
  root,
  selected,
}: {
  text: string;
  resolve: (reference: string) => string | Promise<string>;
  root: string;
  selected?: readonly string[];
}) => {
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
  const inputServices = new Map(Object.entries(document.services));
  const pending = new Set(selected ?? inputServices.keys());
  const references = new Map<string, string>();
  for (const name of pending) {
    const service = inputServices.get(name);
    assert.ok(
      typeof service === "object" && service !== null,
      `Unknown Compose service: ${name}`,
    );
    if (
      "depends_on" in service &&
      typeof service.depends_on === "object" &&
      service.depends_on !== null
    ) {
      const dependencies = Array.isArray(service.depends_on)
        ? service.depends_on
        : Object.keys(service.depends_on);
      for (const dependency of dependencies) {
        assert.ok(
          typeof dependency === "string",
          "Expected a Compose service dependency",
        );
        pending.add(dependency);
      }
    }
    const override: {
      image?: string;
      build?: { additional_contexts: Record<string, string> };
    } = {};
    if ("image" in service && typeof service.image === "string") {
      const image = await resolve(service.image);
      references.set(service.image, image);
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
      const buildImages = dockerfileImages(
        await Bun.file(
          path.resolve(root, context, service.build.dockerfile),
        ).text(),
      );
      const additional_contexts = new Map<string, string>();
      for (const image of buildImages) {
        const resolved = await resolve(image);
        references.set(image, resolved);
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
  return { overrides: { services: Object.fromEntries(services) }, references };
};

if (import.meta.main) {
  pullWaitScale();
  const root = path.resolve(import.meta.dir, "..");
  const args = process.argv.slice(2);
  const mode = args.at(0);
  const enabled = process.env["CI_IMAGE_MIRROR_ENABLED"] === "true";
  const resolve = async (reference: string) =>
    resolveImageReference({
      reference,
      enabled,
      available: async (mirror) => {
        // Rehearsals drop the registry login before running the candidate.
        // Only select the exact mirror digest staged during trusted setup.
        if (process.env["CI_IMAGE_MIRROR_LOOKUP"] === "local") {
          return (
            await dockerCommand(
              ["image", "inspect", mirror],
              PULL_CACHE_CHECK_MS,
            )
          ).ok;
        }
        return mirrorAvailable(
          mirror,
          mode === "--pull-inventory" || mode === "--pull-large-inventory"
            ? SMOKE_MIRROR_LOOKUP_MS
            : undefined,
        );
      },
      disabled: (mirror) => {
        logLookup(mirror, "disabled");
      },
      unlisted: (unlistedReference) => {
        logLookup(unlistedReference, "not-in-inventory");
      },
    });
  if (mode === "--pull-images" || mode === "--pull-local-images") {
    const allowLocalTags = mode === "--pull-local-images";
    assert.ok(
      !allowLocalTags || process.env["CI"] !== "true",
      "Tag-only image overrides are available only outside CI",
    );
    const images = args.slice(1);
    assert.ok(images.length > 0, "At least one image is required");
    const pulls = new Map(
      await Promise.all(
        [...new Set(images)].map(
          async (image): Promise<[string, string | null]> => [
            image,
            await pullImage(
              enabled && !allowLocalTags ? await resolve(image) : image,
              sourceForMirror(image),
              { allowLocalTags },
            ),
          ],
        ),
      ),
    );
    const results = images.map((image) => pulls.get(image));
    if (!results.every(Boolean)) {
      process.exit(1);
    }
    process.stdout.write(`${results.join("\n")}\n`);
  } else if (mode === "--pull-stage-images") {
    const file = args.at(1);
    assert.ok(file, "A Dockerfile path is required");
    const results = await Promise.all(
      Object.values(trustedStageImages(file)).map(async (reference) =>
        pullImage(reference),
      ),
    );
    process.exit(results.every(Boolean) ? 0 : 1);
  } else if (mode === "--pull-large-image") {
    const reference = args.at(1);
    assert.ok(reference, "A pinned image is required");
    const pulled = await pullImage(reference, sourceForMirror(reference), {
      schedule: LARGE_IMAGE_PULL_SCHEDULE,
    });
    if (pulled === null) {
      process.exit(1);
    }
    process.stdout.write(`${pulled}\n`);
  } else if (mode === "--pull-inventory" || mode === "--pull-large-inventory") {
    const names = [...new Set(args.slice(1))];
    assert.ok(names.length > 0, "At least one inventory name is required");
    const prepared = await Promise.all(
      names.map(async (name) => {
        const entry = mirrorImages.find((image) => image.name === name);
        assert.ok(entry, `Unknown inventory image: ${name}`);
        const reference = await pullImage(
          await resolve(entry.source),
          entry.source,
          {
            schedule:
              mode === "--pull-large-inventory"
                ? LARGE_IMAGE_PULL_SCHEDULE
                : IMAGE_PULL_SCHEDULE,
          },
        );
        return { name, reference };
      }),
    );
    const lines: string[] = [];
    for (const { name, reference } of prepared) {
      if (reference === null) {
        process.exit(1);
      }
      lines.push(
        `${name.toUpperCase().replaceAll("-", "_")}_IMAGE=${reference}\n`,
      );
    }
    process.stdout.write(lines.join(""));
  } else if (mode === "--image") {
    const reference = args.at(1);
    assert.ok(reference, "An image reference is required");
    process.stdout.write(`${await resolve(reference)}\n`);
  } else if (mode === "--compose" || mode === "--pull-compose") {
    const file = args.at(1);
    assert.ok(file, "A Compose file is required");
    const selected = mode === "--pull-compose" ? args.slice(2) : undefined;
    if (selected !== undefined) {
      assert.ok(
        selected.length > 0,
        "At least one Compose service is required",
      );
    }
    // The plan visits services one at a time. Starting every mirror lookup
    // first bounds the step by one lookup deadline, not one per service.
    const lookups = new Map<string, Promise<string>>();
    const lookup = async (reference: string) => {
      const started = lookups.get(reference) ?? resolve(reference);
      lookups.set(reference, started);
      return await started;
    };
    const options = {
      text: await Bun.file(file).text(),
      resolve: lookup,
      root: path.dirname(path.resolve(file)),
      ...(selected === undefined ? {} : { selected }),
    };
    await planComposeImages({
      ...options,
      resolve: (reference) => {
        // Failures surface when the plan below awaits the same lookup.
        lookup(reference).catch(() => undefined);
        return reference;
      },
    });
    const plan = await planComposeImages(options);
    let overrides = plan.overrides;
    if (selected !== undefined) {
      const prepared = await Promise.all(
        [...plan.references].map(async ([source, preferred]) => ({
          source,
          preferred,
          pulled: await pullImage(preferred, source),
        })),
      );
      if (prepared.some(({ pulled }) => pulled === null)) {
        process.exit(1);
      }
      if (prepared.some(({ preferred, pulled }) => preferred !== pulled)) {
        const pulledImages = new Map(
          prepared.map(({ source, pulled }) => [source, pulled]),
        );
        // Compose must start the reference that was actually pulled, including
        // the pinned source when the mirror could not serve that digest.
        overrides = (
          await planComposeImages({
            ...options,
            resolve: (reference) => {
              const pulled = pulledImages.get(reference);
              assert.ok(pulled, `Compose image was not prepared: ${reference}`);
              return pulled;
            },
          })
        ).overrides;
      }
    }
    process.stdout.write(`${JSON.stringify(overrides)}\n`);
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
    const preparedImages = await Promise.all(
      images.map(async (image) => {
        const preferred = await resolve(image);
        // The workflow's pre-pull may have prepared the pinned upstream ref.
        if (mode !== "--pull" && preferred !== image) {
          for (const cached of [preferred, image]) {
            if ((await dockerCommand(["image", "inspect", cached], 2000)).ok) {
              return { image, pulled: cached };
            }
          }
        }
        return { image, pulled: await pullImage(preferred, image) };
      }),
    );
    for (const { image, pulled } of preparedImages) {
      if (pulled === null) {
        process.exit(1);
      }
      if (pulled !== image) {
        contexts.push(`${image}=docker-image://${pulled}`);
      }
    }
    if (mode === "--pull") {
      process.exit(0);
    }
    const localContexts: string[] = [];
    if (enabled) {
      for (const [stage, reference] of Object.entries(
        trustedStageImages(file),
      )) {
        const directory = await materializeStageImage(stage, reference);
        localContexts.push(directory);
        contexts.push(`${stage}=${directory}`);
      }
    }
    if (mode === "--build-contexts") {
      process.stdout.write(contexts.length ? `${contexts.join("\n")}\n` : "");
    } else {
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
      try {
        await child.exited;
      } finally {
        for (const directory of localContexts) {
          rmSync(directory, { recursive: true, force: true });
        }
      }
      process.exit(childExitStatus(child));
    }
  } else if (mode === "--sync-sources") {
    // Dependabot Docker and Compose updates: the autofix job commits the
    // result. The optional argument is another repository root.
    const { changes, problems } = await syncInventoryFile(
      path.resolve(args.at(1) ?? root),
    );
    if (problems.length > 0) {
      process.stderr.write(
        `${problems.map((problem) => `::error title=ci-image-sync::${annotation(problem)}`).join("\n")}\n`,
      );
      process.exit(1);
    }
    process.stdout.write(
      changes.length === 0
        ? `${INVENTORY_FILE} already lists every reachable pin\n`
        : changes
            .map(({ name, from, to }) => `${name}: ${from} -> ${to}\n`)
            .join(""),
    );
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
    for (const item of compareCiMirrorReferences(references, mirrorImages)) {
      problems.push(item);
    }
    if (mode !== "--list") {
      const files = trackedPaths(root);
      for (const item of await compareProductMirrorReferences(root, files)) {
        problems.push(item);
      }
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
