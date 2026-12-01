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
 * Merge groups and pull requests from this repository use the CI mirror or
 * fail: every shard falling back at once is what exhausts the upstream pull
 * limit. Only a fork pull request, which cannot read the mirror, falls back.
 */
export const mirrorRequired = ({
  eventName,
  repository,
  event,
}: {
  eventName: string | undefined;
  repository: string | undefined;
  event: unknown;
}) => {
  if (eventName === "merge_group") {
    return true;
  }
  if (eventName !== "pull_request") {
    return false;
  }
  const head =
    typeof event === "object" &&
    event !== null &&
    "pull_request" in event &&
    typeof event.pull_request === "object" &&
    event.pull_request !== null &&
    "head" in event.pull_request &&
    typeof event.pull_request.head === "object" &&
    event.pull_request.head !== null &&
    "repo" in event.pull_request.head &&
    typeof event.pull_request.head.repo === "object" &&
    event.pull_request.head.repo !== null &&
    "full_name" in event.pull_request.head.repo
      ? event.pull_request.head.repo.full_name
      : undefined;
  // Without a readable head repository the run is not proven to be a fork.
  return typeof head !== "string" || head === repository;
};

const PIN_CHANGE_HINT =
  'A pull request that changes scripts/ci-service-images.json publishes its new pins in its "Mirror CI service images" run: check that run, then run this again.';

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

/** Limits on a pin list that has not been reviewed yet. */
export const PULL_REQUEST_PIN_LIMITS = {
  bytes: 64 * 1024,
  entries: 64,
  newPins: 4,
};

/**
 * The new pins a pull request (or a dispatched branch) may publish before it
 * is merged. main's own list is the allowlist: each mirror name keeps the
 * upstream repository it has on main, so a new image family or another
 * registry must merge through review first and is then mirrored on push.
 */
export const pullRequestPins = (
  text: string,
  main: readonly MirrorImage[],
  limits = PULL_REQUEST_PIN_LIMITS,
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
  // mirrored before review: its pull request pulls it from upstream, and the
  // push trigger mirrors it once it is merged.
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
 * A fork's pull request cannot publish to the mirror, so a pin change it
 * makes would pass its own CI from upstream and then fail its merge group,
 * which requires the mirror. It fails its own inventory check instead.
 */
export const forkPinChange = (
  head: readonly MirrorImage[],
  base: readonly MirrorImage[] | undefined,
) => {
  const entries = (images: readonly MirrorImage[]) =>
    images
      .map(({ name, source }) => `${name}\t${source}`)
      .toSorted()
      .join("\n");
  if (base !== undefined && entries(head) === entries(base)) {
    return undefined;
  }
  return "A pull request from a fork cannot change scripts/ci-service-images.json: its digests must be in the CI mirror before it can be queued. A maintainer pushes the change to a branch of this repository, whose mirror run publishes them, and opens the pull request from there.";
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

// A pull request that adds a pin starts its mirror run beside its CI. The
// planner waits a bounded time for such a digest; a pin the base branch
// already had does not wait, since the base's mirror runs published it.
export const waitForNewPin = async (
  lookup: () => Promise<MirrorLookup>,
  wait: (milliseconds: number) => Promise<void>,
  budgetMilliseconds: number,
  intervalMilliseconds = 20_000,
) => {
  let result = await lookup();
  for (
    let waited = 0;
    result.state === "absent" && waited < budgetMilliseconds;
    waited += intervalMilliseconds
  ) {
    await wait(intervalMilliseconds);
    result = await lookup();
  }
  return result;
};

export const isNewPin = (
  reference: string,
  base: readonly MirrorImage[] | undefined,
) =>
  base !== undefined &&
  !base.some((image) => mirrorImageReference(image) === reference);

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
  const value = (...keys: string[]) => {
    let current = event;
    for (const key of keys) {
      if (
        typeof current !== "object" ||
        current === null ||
        !(key in current)
      ) {
        return undefined;
      }
      current = (current as Record<string, unknown>)[key];
    }
    return current;
  };
  let sha: unknown;
  if (eventName === "pull_request") {
    sha = value("pull_request", "base", "sha");
  } else if (eventName === "merge_group") {
    sha = value("merge_group", "base_sha");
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
const readBase = () => (baseInventory ??= readBaseInventory());

const imageFor = (mirror: string) =>
  mirrorImages.find((image) => mirrorImageReference(image) === mirror);

const newPinWaitMilliseconds = async (reference: string) => {
  const seconds = Number(process.env["CI_MIRROR_NEW_PIN_WAIT_SECONDS"] ?? 0);
  if (!Number.isInteger(seconds) || seconds <= 0) {
    return 0;
  }
  const base = await readBase();
  const image = imageFor(reference);
  // A new image family is never mirrored before merge: nothing to wait for.
  return isNewPin(reference, base) &&
    image !== undefined &&
    !newImageFamily(image, base)
    ? seconds * 1000
    : 0;
};

/** Whether this run may pull this image from upstream when the mirror fails. */
const fallbackAllowed = async (mirror: string) => {
  if (!required) {
    return true;
  }
  const image = imageFor(mirror);
  if (image === undefined || !newImageFamily(image, await readBase())) {
    return false;
  }
  process.stderr.write(
    `::warning title=ci-mirror-new-image::${annotation(
      `${image.name} is new in this change and not in the CI mirror before merge; pulling ${image.source} by digest`,
    )}\n`,
  );
  return true;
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

const required = mirrorRequired({
  eventName: process.env["GITHUB_EVENT_NAME"],
  repository: process.env["GITHUB_REPOSITORY"],
  event: readEvent(),
});

const mirrorAvailable = async (reference: string) => {
  const budget = await newPinWaitMilliseconds(reference);
  const lookup = await waitForNewPin(
    async () => {
      const result = await inspectMirror(
        reference,
        inspectWithDocker,
        Bun.sleep,
      );
      if (result.state === "absent" && budget > 0) {
        process.stderr.write(
          `Waiting for this pull request's mirror run to publish ${reference}\n`,
        );
      }
      return result;
    },
    Bun.sleep,
    budget,
  );
  if (lookup.state === "available") {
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
    const { images, problems } = pullRequestPins(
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
    if (process.env["GITHUB_EVENT_NAME"] === "pull_request" && !required) {
      const problem = forkPinChange(mirrorImages, await readBase());
      if (problem !== undefined) {
        problems.push(problem);
      }
    }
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
