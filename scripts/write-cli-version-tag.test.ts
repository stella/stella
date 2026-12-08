import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import * as v from "valibot";

import {
  type CliTagOutcome,
  describeOutcome,
  type Gh,
  writeCliVersionTag,
} from "./write-cli-version-tag";

const REPO = "stella/stella";
const RELEASE_SHA = "a".repeat(40);
const OTHER_SHA = "b".repeat(40);
const TAG_OBJECT = "c".repeat(40);

type World = {
  /** The release publication manifest at the release commit. */
  releaseDates?: unknown;
  /** CLI manifests by ref (the release SHA, or a release tag). */
  cli?: Record<string, unknown>;
  /** The existing tag, as the refs API reports it. */
  tag?: { type: "commit" | "tag"; sha: string } | "unreadable";
  /** The API's answer to creating the tag. */
  create?: "ok" | "refused";
};

const fakeGh = (world: World) => {
  const calls: string[][] = [];
  const gh: Gh = (args) => {
    calls.push([...args]);
    const path = args.find((arg) => arg.startsWith("repos/")) ?? "";
    const contents = /^repos\/[^/]+\/[^/]+\/contents\/(.+)\?ref=(.+)$/u.exec(
      path,
    );
    if (contents) {
      const [, file, ref] = contents;
      const releaseDatesAtRelease =
        ref === RELEASE_SHA ? world.releaseDates : undefined;
      const value =
        file === "apps/landing/src/data/changelog-release-dates.json"
          ? releaseDatesAtRelease
          : world.cli?.[ref ?? ""];
      return value === undefined
        ? { ok: false, stdout: "", stderr: "gh: Not Found (HTTP 404)" }
        : {
            ok: true,
            stdout: typeof value === "string" ? value : JSON.stringify(value),
            stderr: "",
          };
    }
    if (path.includes("/git/ref/tags/")) {
      if (world.tag === "unreadable") {
        return {
          ok: false,
          stdout: "",
          stderr: "gh: Server Error (HTTP 502)",
        };
      }
      return world.tag === undefined
        ? { ok: false, stdout: "", stderr: "gh: Not Found (HTTP 404)" }
        : {
            ok: true,
            stdout: `${world.tag.type} ${world.tag.sha}\n`,
            stderr: "",
          };
    }
    if (path.endsWith(`/git/tags/${TAG_OBJECT}`)) {
      return { ok: true, stdout: `${OTHER_SHA}\n`, stderr: "" };
    }
    if (path.endsWith("/git/refs") && args.includes("POST")) {
      return world.create === "refused"
        ? {
            ok: false,
            stdout: "",
            stderr: "gh: Resource not accessible by integration (HTTP 403)\n",
          }
        : { ok: true, stdout: "{}", stderr: "" };
    }
    return { ok: false, stdout: "", stderr: `unexpected call ${path}` };
  };
  return { gh, calls };
};

const promoted = {
  _note: "fixture",
  "v1.2.1": "2026-01-01T00:00:00Z",
  "v1.2.2": "2026-01-02T00:00:00Z",
  "v1.2.3": null,
};

const cliManifest = (version: unknown) => ({ name: "@stll/cli", version });

const world = (overrides: World = {}): World => ({
  releaseDates: promoted,
  cli: {
    [RELEASE_SHA]: cliManifest("8.17.0"),
    "v1.2.2": cliManifest("8.16.1"),
  },
  create: "ok",
  ...overrides,
});

const run = (setup: World, releaseRef = "v1.2.4") => {
  const { gh, calls } = fakeGh(setup);
  const outcome = writeCliVersionTag({
    repo: REPO,
    releaseRef,
    releaseSha: RELEASE_SHA,
    gh,
  });
  return {
    outcome,
    calls,
    created: calls.filter((call) => call.includes("POST")),
  };
};

test("a release that introduces the CLI version creates its tag on the release commit", () => {
  const { outcome, created } = run(world());
  expect(outcome).toEqual({
    kind: "created",
    tag: "@stll/cli@8.17.0",
    sha: RELEASE_SHA,
  });
  expect(created).toEqual([
    [
      "api",
      "--method",
      "POST",
      `repos/${REPO}/git/refs`,
      "-f",
      "ref=refs/tags/@stll/cli@8.17.0",
      "-f",
      `sha=${RELEASE_SHA}`,
    ],
  ]);
  expect(describeOutcome(outcome)).toEqual({
    line: `created @stll/cli@8.17.0 at ${RELEASE_SHA}`,
    warning: false,
  });
});

// v1.2.3 was finalized but never promoted (null), so the reference is v1.2.2.
test("the reference is the newest promoted release, not an unpromoted one", () => {
  const { outcome, calls } = run(
    world({
      cli: {
        [RELEASE_SHA]: cliManifest("8.17.0"),
        "v1.2.2": cliManifest("8.16.1"),
        "v1.2.3": cliManifest("8.17.0"),
      },
    }),
  );
  expect(outcome.kind).toBe("created");
  expect(
    calls.some((call) => call.some((arg) => arg.endsWith("ref=v1.2.3"))),
  ).toBe(false);
});

test("a CLI version the previous promoted release carried gets no tag", () => {
  const { outcome, created } = run(
    world({
      cli: {
        [RELEASE_SHA]: cliManifest("8.16.1"),
        "v1.2.2": cliManifest("8.16.1"),
      },
    }),
  );
  expect(outcome).toEqual({
    kind: "skipped",
    reason: "@stll/cli@8.16.1 belongs to v1.2.2, which carried it",
  });
  expect(created).toEqual([]);
});

const presentCases: readonly [string, World["tag"], string, boolean][] = [
  [
    "a lightweight tag on the release commit",
    { type: "commit", sha: RELEASE_SHA },
    RELEASE_SHA,
    false,
  ],
  [
    "a lightweight tag on another commit",
    { type: "commit", sha: OTHER_SHA },
    OTHER_SHA,
    true,
  ],
  [
    "an annotated tag on another commit",
    { type: "tag", sha: TAG_OBJECT },
    OTHER_SHA,
    true,
  ],
];
for (const [name, tag, target, warning] of presentCases) {
  test(`${name} is left as it is and reported`, () => {
    const { outcome, created } = run(world({ tag }));
    expect(outcome).toEqual({
      kind: "present",
      tag: "@stll/cli@8.17.0",
      sha: RELEASE_SHA,
      target,
    });
    expect(created).toEqual([]);
    expect(describeOutcome(outcome).warning).toBe(warning);
  });
}

test("a refused write reports the API's message and warns", () => {
  const { outcome } = run(world({ create: "refused" }));
  expect(outcome).toEqual({
    kind: "refused",
    tag: "@stll/cli@8.17.0",
    sha: RELEASE_SHA,
    message: "gh: Resource not accessible by integration (HTTP 403)",
  });
  expect(describeOutcome(outcome)).toEqual({
    line: `refused: @stll/cli@8.17.0 at ${RELEASE_SHA}: gh: Resource not accessible by integration (HTTP 403); the CLI publish creates the tag`,
    warning: true,
  });
});

test("an unreadable tag is reported and nothing is written", () => {
  const { outcome, created } = run(world({ tag: "unreadable" }));
  expect(outcome).toEqual({
    kind: "refused",
    tag: "@stll/cli@8.17.0",
    sha: RELEASE_SHA,
    message: "reading the tag failed: gh: Server Error (HTTP 502)",
  });
  expect(created).toEqual([]);
});

const skipCases: readonly [string, World, string, string][] = [
  ["an RC", world(), "v1.2.4-rc.1", "v1.2.4-rc.1 is not a final release"],
  [
    "a missing release manifest",
    world({ releaseDates: undefined }),
    "v1.2.4",
    `cannot read apps/landing/src/data/changelog-release-dates.json at ${RELEASE_SHA}`,
  ],
  [
    "no promoted release below",
    world({ releaseDates: { _note: "fixture", "v1.2.3": null } }),
    "v1.2.4",
    "The release publication manifest records no promoted release below 1.2.4.",
  ],
  ...(
    [
      ["a prerelease", cliManifest("8.17.0-beta.1")],
      ["a leading zero", cliManifest("08.17.0")],
      ["a non-string", cliManifest(8)],
      ["no version", { name: "@stll/cli" }],
      ["no JSON", "{ name"],
      ["an array", []],
    ] as const
  ).map(([name, manifest]): [string, World, string, string] => [
    `a CLI manifest with ${name}`,
    world({
      cli: { [RELEASE_SHA]: manifest, "v1.2.2": cliManifest("8.16.1") },
    }),
    "v1.2.4",
    `packages/cli/package.json at ${RELEASE_SHA} names no stable CLI version`,
  ]),
  ...(
    [
      ["missing", undefined],
      ["without a string version", cliManifest(null)],
    ] as const
  ).map(([name, manifest]): [string, World, string, string] => [
    `a previous release CLI manifest ${name}`,
    world({
      cli: {
        [RELEASE_SHA]: cliManifest("8.17.0"),
        ...(manifest === undefined ? {} : { "v1.2.2": manifest }),
      },
    }),
    "v1.2.4",
    "cannot read the CLI version of v1.2.2",
  ]),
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
  expect(index).toBeGreaterThan(names.indexOf("Setup Bun"));
  const step = job.steps[index];
  expect(step?.["continue-on-error"]).toBe(true);
  // The workflow expression, spelled without a template placeholder.
  expect(step?.env?.["RELEASE_SHA"]).toBe(
    ["$", "{{ needs.resolve.outputs.release_sha }}"].join(""),
  );
  expect(step?.run).toBe(
    'bun scripts/write-cli-version-tag.ts --repo "$GITHUB_REPOSITORY" --release-ref "$RELEASE_REF" --release-sha "$RELEASE_SHA"',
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
