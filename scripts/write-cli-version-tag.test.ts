import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as v from "valibot";

import {
  type CliTagOutcome,
  describeOutcome,
  type Gh,
  type GhResult,
  writeCliVersionTags,
} from "./write-cli-version-tag";

const REPO = "stella/stella";
const RELEASE_SHA = "a".repeat(40);
const OTHER_SHA = "b".repeat(40);
const TAG_OBJECT = "c".repeat(40);
const INNER_TAG_OBJECT = "d".repeat(40);
const TAG = "@stll/cli@8.17.0";
const TAG_REF_PATH = `repos/${REPO}/git/ref/tags/%40stll%2Fcli%408.17.0`;
const FILES_TAG = "cli-v8.17.0";
const FILES_TAG_REF_PATH = `repos/${REPO}/git/ref/tags/${FILES_TAG}`;
const TAG_REF_PATHS = [TAG_REF_PATH, FILES_TAG_REF_PATH];

type GitObject = { type: string; sha: string };

type World = {
  /** The GitHub Releases listing, one page. */
  releases?: unknown;
  /** CLI manifests by the ref the contents API is asked for. */
  cli?: Record<string, unknown>;
  /** The ref object of both tags; "unreadable" answers a server error. */
  tag?: GitObject | "unreadable";
  /** Annotated tag objects by SHA. */
  tagObjects?: Record<string, GitObject>;
  /** The answer to creating the tag; "exists" also creates it at OTHER_SHA. */
  create?: "ok" | "refused" | "exists";
  /** Paths that answer with a server error. */
  failing?: readonly string[];
};

const answer = (value: unknown): GhResult =>
  value === undefined
    ? { ok: false, httpStatus: 404 }
    : {
        ok: true,
        stdout: typeof value === "string" ? value : JSON.stringify(value),
      };

const fakeGh = (world: World) => {
  const calls: string[][] = [];
  let tag = world.tag;
  const gh: Gh = (args) => {
    calls.push([...args]);
    const target = args.find((arg) => arg.startsWith("repos/")) ?? "";
    if (
      world.failing?.includes(target) ||
      (TAG_REF_PATHS.includes(target) && tag === "unreadable")
    ) {
      return { ok: false, httpStatus: 502 };
    }
    const contents =
      /^repos\/[^/]+\/[^/]+\/contents\/packages\/cli\/package\.json\?ref=(.+)$/u.exec(
        target,
      );
    if (contents) {
      return answer(world.cli?.[decodeURIComponent(contents[1] ?? "")]);
    }
    if (target === `repos/${REPO}/releases?per_page=100`) {
      // --slurp wraps each page; a non-list answer stays as it came.
      return answer(
        Array.isArray(world.releases) ? [world.releases] : world.releases,
      );
    }
    if (TAG_REF_PATHS.includes(target)) {
      return answer(tag === undefined ? undefined : { object: tag });
    }
    const tagObject = /^repos\/[^/]+\/[^/]+\/git\/tags\/([0-9a-f]{40})$/u.exec(
      target,
    );
    if (tagObject) {
      const object = world.tagObjects?.[tagObject[1] ?? ""];
      return answer(object === undefined ? undefined : { object });
    }
    if (target === `repos/${REPO}/git/refs` && args.includes("POST")) {
      if (world.create === "refused") {
        return { ok: false, httpStatus: 403 };
      }
      if (world.create === "exists") {
        tag = { type: "commit", sha: OTHER_SHA };
        return { ok: false, httpStatus: 422 };
      }
      return { ok: true, stdout: "{}" };
    }
    throw new Error(`unexpected gh call: ${args.join(" ")}`);
  };
  return { gh, calls };
};

const release = (tagName: string, publishedAt: string | null) => ({
  tag_name: tagName,
  draft: publishedAt === null,
  published_at: publishedAt,
});

const cliManifest = (version: unknown) => ({ name: "@stll/cli", version });

// v1.2.3 was finalized but never promoted (a draft), so the reference for
// v1.2.4 is v1.2.2.
const world = (overrides: World = {}): World => ({
  releases: [
    release("v1.2.4-rc.1", null),
    release("v1.2.3", null),
    release("v1.2.2", "2026-01-02T00:00:00Z"),
    release("v1.2.1", "2026-01-01T00:00:00Z"),
  ],
  cli: {
    [RELEASE_SHA]: cliManifest("8.17.0"),
    "refs/tags/v1.2.2": cliManifest("8.16.1"),
    "refs/tags/v1.2.3": cliManifest("8.17.0"),
  },
  create: "ok",
  ...overrides,
});

const run = (setup: World, releaseRef = "v1.2.4") => {
  const { gh, calls } = fakeGh(setup);
  const outcomes = writeCliVersionTags({
    repo: REPO,
    releaseRef,
    releaseSha: RELEASE_SHA,
    gh,
  });
  return {
    outcome: outcomes[0] ?? expect.unreachable("No tag outcome"),
    outcomes,
    calls,
    created: calls.filter((call) => call.includes("POST")),
  };
};

test("a release that introduces the CLI version creates its tags on the release commit", () => {
  const { outcome, outcomes, calls, created } = run(world());
  expect(outcomes).toEqual([
    { kind: "created", tag: TAG, sha: RELEASE_SHA },
    { kind: "created", tag: FILES_TAG, sha: RELEASE_SHA },
  ]);
  expect(created).toEqual(
    [TAG, FILES_TAG].map((tag) => [
      "api",
      "--method",
      "POST",
      `repos/${REPO}/git/refs`,
      "-f",
      `ref=refs/tags/${tag}`,
      "-f",
      `sha=${RELEASE_SHA}`,
    ]),
  );
  const reads = calls.filter((call) => !call.includes("POST"));
  expect(reads.map((call) => call.at(-1))).toEqual([
    `repos/${REPO}/contents/packages/cli/package.json?ref=${RELEASE_SHA}`,
    `repos/${REPO}/releases?per_page=100`,
    `repos/${REPO}/contents/packages/cli/package.json?ref=refs%2Ftags%2Fv1.2.2`,
    ...TAG_REF_PATHS,
  ]);
  expect(describeOutcome(outcome)).toEqual({
    line: `created ${TAG} at ${RELEASE_SHA}`,
    warning: false,
  });
});

// The committed publication manifest can still record a release as
// unpromoted when it promoted after the cut; the live listing is the truth.
test("a release promoted after this one's cut owns the CLI version it carried", () => {
  const { outcome, created } = run(
    world({
      releases: [
        release("v1.2.3", "2026-01-03T00:00:00Z"),
        release("v1.2.2", "2026-01-02T00:00:00Z"),
      ],
    }),
  );
  expect(outcome).toEqual({
    kind: "skipped",
    reason: `${TAG} belongs to v1.2.3, which carried it`,
  });
  expect(created).toEqual([]);
});

test("a previous promoted release without the CLI leaves the version to this release", () => {
  const { outcome } = run(
    world({ cli: { [RELEASE_SHA]: cliManifest("8.17.0") } }),
  );
  expect(outcome.kind).toBe("created");
});

const presentCases: readonly [string, World, string, boolean][] = [
  [
    "a lightweight tag on the release commit",
    { tag: { type: "commit", sha: RELEASE_SHA } },
    RELEASE_SHA,
    false,
  ],
  [
    "a lightweight tag on another commit",
    { tag: { type: "commit", sha: OTHER_SHA } },
    OTHER_SHA,
    true,
  ],
  [
    "an annotated tag on the release commit",
    {
      tag: { type: "tag", sha: TAG_OBJECT },
      tagObjects: { [TAG_OBJECT]: { type: "commit", sha: RELEASE_SHA } },
    },
    RELEASE_SHA,
    false,
  ],
  [
    "a tag of a tag on another commit",
    {
      tag: { type: "tag", sha: TAG_OBJECT },
      tagObjects: {
        [TAG_OBJECT]: { type: "tag", sha: INNER_TAG_OBJECT },
        [INNER_TAG_OBJECT]: { type: "commit", sha: OTHER_SHA },
      },
    },
    OTHER_SHA,
    true,
  ],
  [
    "a tag another writer created in between",
    { create: "exists" },
    OTHER_SHA,
    true,
  ],
];
for (const [name, overrides, target, warning] of presentCases) {
  test(`${name} is reported where it points`, () => {
    const { outcome, created } = run(world(overrides));
    expect(outcome).toEqual({
      kind: "present",
      tag: TAG,
      sha: RELEASE_SHA,
      target,
    });
    expect(created.length).toBe(overrides.create === "exists" ? 1 : 0);
    expect(describeOutcome(outcome).warning).toBe(warning);
  });
}

test("a refused write reports its HTTP status and warns", () => {
  const { outcome } = run(world({ create: "refused" }));
  expect(outcome).toEqual({
    kind: "refused",
    tag: TAG,
    sha: RELEASE_SHA,
    message: "HTTP 403",
  });
  expect(describeOutcome(outcome)).toEqual({
    line: `refused: ${TAG} at ${RELEASE_SHA}: HTTP 403; the CLI publish creates the tag`,
    warning: true,
  });
});

const failedCases: readonly [string, World, string][] = [
  [
    "an unreadable tag",
    { tag: "unreadable" },
    `reading ${TAG} failed: HTTP 502`,
  ],
  [
    "a missing tag object",
    { tag: { type: "tag", sha: TAG_OBJECT } },
    `reading ${TAG} failed: tag object ${TAG_OBJECT}: not found`,
  ],
  [
    "a tag naming a tree",
    { tag: { type: "tree", sha: OTHER_SHA } },
    `reading ${TAG} failed: ${TAG} does not name a commit`,
  ],
  [
    "an unreadable release listing",
    { failing: [`repos/${REPO}/releases?per_page=100`] },
    "reading the GitHub Releases failed: HTTP 502",
  ],
  [
    "a release listing that is not a list",
    { releases: { message: "nope" } },
    "reading the GitHub Releases failed: the listing is not a list",
  ],
  [
    "an unreadable CLI manifest",
    {
      failing: [
        `repos/${REPO}/contents/packages/cli/package.json?ref=${RELEASE_SHA}`,
      ],
    },
    `reading packages/cli/package.json at ${RELEASE_SHA} failed: HTTP 502`,
  ],
  [
    "a CLI manifest that is not JSON",
    { cli: { [RELEASE_SHA]: "{ name" } },
    `reading packages/cli/package.json at ${RELEASE_SHA} failed: the answer is not JSON`,
  ],
  [
    "an unreadable previous CLI manifest",
    {
      failing: [
        `repos/${REPO}/contents/packages/cli/package.json?ref=refs%2Ftags%2Fv1.2.2`,
      ],
    },
    "reading packages/cli/package.json at v1.2.2 failed: HTTP 502",
  ],
];
for (const [name, overrides, reason] of failedCases) {
  test(`${name} writes no tag and warns`, () => {
    const { outcome, created } = run(world(overrides));
    expect(outcome).toEqual({ kind: "failed", reason });
    expect(created).toEqual([]);
    expect(describeOutcome(outcome)).toEqual({
      line: `not written: ${reason}; the CLI publish creates the tag`,
      warning: true,
    });
  });
}

const unstableManifests: readonly [string, unknown][] = [
  ["a prerelease", cliManifest("8.17.0-beta.1")],
  ["a leading zero", cliManifest("08.17.0")],
  ["a non-string version", cliManifest(8)],
  ["no version", { name: "@stll/cli" }],
  ["an unscoped name", { name: "cli", version: "8.17.0" }],
  ["an array", []],
];
const skipCases: readonly [string, World, string, string][] = [
  ["an RC", world(), "v1.2.4-rc.1", "v1.2.4-rc.1 is not a final release"],
  [
    "no promoted release below",
    world({
      releases: [
        release("v1.2.3", null),
        release("v1.2.5", "2026-01-05T00:00:00Z"),
      ],
    }),
    "v1.2.4",
    "The release publication manifest records no promoted release below 1.2.4.",
  ],
  [
    "a CLI version the previous promoted release carried",
    world({
      cli: {
        [RELEASE_SHA]: cliManifest("8.16.1"),
        "refs/tags/v1.2.2": cliManifest("8.16.1"),
      },
    }),
    "v1.2.4",
    "@stll/cli@8.16.1 belongs to v1.2.2, which carried it",
  ],
  ...unstableManifests.map(
    ([name, manifest]): [string, World, string, string] => [
      `a CLI manifest with ${name}`,
      world({
        cli: {
          [RELEASE_SHA]: manifest,
          "refs/tags/v1.2.2": cliManifest("8.16.1"),
        },
      }),
      "v1.2.4",
      `packages/cli/package.json at ${RELEASE_SHA} names no stable CLI version`,
    ],
  ),
];

test("release.yml writes the tag only after a successful promote, without holding back the release", () => {
  const workflow = v.parse(
    v.object({
      jobs: v.object({
        "publish-release": v.object({
          needs: v.array(v.string()),
          if: v.string(),
          permissions: v.record(v.string(), v.string()),
          steps: v.array(
            v.object({
              name: v.optional(v.string()),
              run: v.optional(v.string()),
              env: v.optional(v.record(v.string(), v.string())),
              "continue-on-error": v.optional(v.unknown()),
              "timeout-minutes": v.optional(v.number()),
            }),
          ),
        }),
      }),
    }),
    Bun.YAML.parse(
      readFileSync(
        new URL("../.github/workflows/release.yml", import.meta.url),
        "utf-8",
      ),
    ),
  );
  const job = workflow.jobs["publish-release"];
  expect(job.needs).toContain("promote-production");
  expect(job.if).toContain("needs.promote-production.result == 'success'");
  expect(job.permissions["contents"]).toBe("write");
  const names = job.steps.map((step) => step.name);
  const index = names.indexOf("Write the CLI version tag");
  for (const earlier of [
    "Checkout trusted tooling",
    "Publish GitHub release",
    "Setup Bun",
  ]) {
    expect(names.indexOf(earlier)).toBeGreaterThanOrEqual(0);
    expect(index).toBeGreaterThan(names.indexOf(earlier));
  }
  const step = job.steps[index];
  expect(step?.["continue-on-error"]).toBe(true);
  expect(step?.["timeout-minutes"]).toBe(5);
  // The workflow expressions, spelled without template placeholders.
  const expression = (body: string) => ["$", `{{ ${body} }}`].join("");
  expect(step?.env).toEqual({
    GH_TOKEN: expression("secrets.GITHUB_TOKEN"),
    RELEASE_REF: expression("needs.resolve.outputs.release_ref"),
    RELEASE_SHA: expression("needs.resolve.outputs.release_sha"),
  });
  expect(step?.run).toBe(
    'bun scripts/write-cli-version-tag.ts --repo "$GITHUB_REPOSITORY" --release-ref "$RELEASE_REF" --release-sha "$RELEASE_SHA"',
  );
});

const script = path.join(import.meta.dir, "write-cli-version-tag.ts");

// publish-release runs the script after Setup Bun alone, with no install.
test("the script loads nothing but Node built-ins and the release policy", () => {
  const imports = (file: string) =>
    new Bun.Transpiler({ loader: "ts" })
      .scanImports(
        // The scanner reads module source, not a script's shebang line.
        readFileSync(path.join(import.meta.dir, file), "utf-8").replace(
          /^#!.*\n/u,
          "",
        ),
      )
      .map(({ path: specifier }) => specifier);
  expect(
    imports("write-cli-version-tag.ts").filter(
      (specifier) => !specifier.startsWith("node:"),
    ),
  ).toEqual(["./promoted-release-policy"]);
  expect(
    imports("promoted-release-policy.ts").filter(
      (specifier) => !specifier.startsWith("node:"),
    ),
  ).toEqual([]);
});

test("the command refuses incomplete arguments", () => {
  const result = Bun.spawnSync(
    [process.execPath, script, "--repo", REPO, "--release-ref", "v1.2.4"],
    { stdout: "pipe", stderr: "pipe" },
  );
  expect(result.exitCode).toBe(2);
  expect(result.stderr.toString()).toContain("usage:");
});

test("the command logs its outcome and adds it to the step summary", () => {
  const summary = path.join(
    mkdtempSync(path.join(tmpdir(), "cli-version-tag-")),
    "summary.md",
  );
  const result = Bun.spawnSync(
    [
      process.execPath,
      script,
      "--repo",
      REPO,
      "--release-ref",
      "v1.2.4-rc.1",
      "--release-sha",
      RELEASE_SHA,
    ],
    {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, GITHUB_STEP_SUMMARY: summary },
    },
  );
  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).toBe(
    "CLI version tag skipped: v1.2.4-rc.1 is not a final release\n",
  );
  expect(readFileSync(summary, "utf-8")).toBe(
    "CLI version tag: skipped: v1.2.4-rc.1 is not a final release\n",
  );
});

for (const [name, setup, releaseRef, reason] of skipCases) {
  test(`${name} writes no tag and says why`, () => {
    const { outcome, created } = run(setup, releaseRef);
    expect(outcome).toEqual({
      kind: "skipped",
      reason,
    } satisfies CliTagOutcome);
    expect(created).toEqual([]);
    expect(describeOutcome(outcome)).toEqual({
      line: `skipped: ${reason}`,
      warning: false,
    });
  });
}
