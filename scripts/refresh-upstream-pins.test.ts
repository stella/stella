import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import * as v from "valibot";

import { rejectionOf } from "@stll/property-testing/rejection";

import {
  applyPlan,
  compareVersions,
  parseFailures,
  parsePlan,
  PIN_HOLDS,
  readCurrentPins,
  readSourceTexts,
  regeneratedFiles,
  regenerationJobs,
  renderBody,
  resolvePlan,
  REVIEW_REQUIRED,
} from "./refresh-upstream-pins";
import type { CurrentPins, Plan, Upstream } from "./refresh-upstream-pins";

const DAY_MS = 86_400_000;
const NOW = new Date("2026-12-02T06:00:00Z");
const CUTOFF_MS = NOW.getTime() - 5 * DAY_MS;
const iso = (ms: number) => new Date(ms).toISOString();
const sha = (seed: string) => seed.repeat(40).slice(0, 40);

const PINS: CurrentPins = {
  holidays: "0.109",
  snowball: { release: "v3.1.1", commit: sha("a") },
  courtsDb: { commit: sha("c"), digest: "d".repeat(64) },
  reportersDb: sha("e"),
};

/**
 * A default branch: its live head and GitHub's push record, newest first.
 * Commit dates play no part; the resolver never reads them for branches.
 */
type Branch = {
  head: string;
  pushes: { at: number; after: string }[];
  /** Activities per page; GitHub links each page to the next by cursor. */
  pageSize?: number;
};
const settled = (head: string): Branch => ({
  head,
  pushes: [{ at: CUTOFF_MS - DAY_MS, after: head }],
});

/** A fake upstream: every pin sits at its current value unless overridden. */
const world = (
  overrides: {
    holidays?: Record<string, { at: number | number[]; yanked?: boolean }>;
    tags?: { tag: string; commit: string; at: number; annotated: boolean }[];
    snowballMain?: Branch;
    courts?: Branch;
    reporters?: Branch;
    compare?: Record<string, string>;
    failing?: string;
  } = {},
): Upstream => {
  const routes = new Map<string, () => unknown>();
  const links = new Map<string, string>();
  const holidays = overrides.holidays ?? {
    "0.109": { at: CUTOFF_MS - 30 * DAY_MS },
  };
  routes.set("https://pypi.org/pypi/holidays/json", () => ({
    releases: Object.fromEntries(
      Object.entries(holidays).map(([version, { at, yanked }]) => [
        version,
        [at].flat().map((upload) => ({
          upload_time_iso_8601: iso(upload),
          yanked: yanked ?? false,
        })),
      ]),
    ),
  }));

  const tags = overrides.tags ?? [
    {
      tag: "v3.1.1",
      commit: sha("a"),
      at: CUTOFF_MS - 90 * DAY_MS,
      annotated: true,
    },
  ];
  routes.set(
    "https://api.github.com/repos/snowballstem/snowball/git/matching-refs/tags/v?per_page=100&page=1",
    () =>
      tags.map(({ tag, commit, annotated }) => ({
        ref: `refs/tags/${tag}`,
        object: annotated
          ? { type: "tag", sha: sha(tag.replaceAll(/\D/gu, "")) }
          : { type: "commit", sha: commit },
      })),
  );
  for (const { tag, commit, at, annotated } of tags) {
    if (annotated) {
      routes.set(
        `https://api.github.com/repos/snowballstem/snowball/git/tags/${sha(tag.replaceAll(/\D/gu, ""))}`,
        () => ({
          tagger: { date: iso(at) },
          object: { type: "commit", sha: commit },
        }),
      );
    } else {
      routes.set(
        `https://api.github.com/repos/snowballstem/snowball/git/commits/${commit}`,
        () => ({ committer: { date: iso(at) } }),
      );
    }
  }

  const branch = (repo: string, { head, pushes, pageSize = 100 }: Branch) => {
    routes.set(
      `https://api.github.com/repos/${repo}/git/ref/heads/main`,
      () => ({ object: { sha: head } }),
    );
    const first = `https://api.github.com/repos/${repo}/activity?ref=refs/heads/main&direction=desc&per_page=100`;
    const pages = Math.max(1, Math.ceil(pushes.length / pageSize));
    const pageUrl = (index: number) =>
      index === 0 ? first : `${first}&after=cursor${String(index)}`;
    for (let index = 0; index < pages; index += 1) {
      routes.set(pageUrl(index), () =>
        pushes
          .slice(index * pageSize, (index + 1) * pageSize)
          .map(({ at, after }) => ({
            timestamp: iso(at).replace(/\.\d+Z$/u, "Z"),
            activity_type: "push",
            after,
          })),
      );
      if (index + 1 < pages) {
        links.set(pageUrl(index), pageUrl(index + 1));
      }
    }
  };
  branch("snowballstem/snowball", overrides.snowballMain ?? settled(sha("a")));
  branch("freelawproject/courts-db", overrides.courts ?? settled(sha("c")));
  branch(
    "freelawproject/reporters-db",
    overrides.reporters ?? settled(sha("e")),
  );
  for (const [range, status] of Object.entries(overrides.compare ?? {})) {
    const [repo, spec] = range.split(" ");
    routes.set(
      `https://api.github.com/repos/${String(repo)}/compare/${String(spec)}?per_page=1`,
      () => ({ status }),
    );
  }

  return {
    githubToken: "token",
    fetch: async (url) => {
      if (url === overrides.failing) {
        return new Response("upstream trouble", { status: 502 });
      }
      if (
        url.startsWith(
          "https://raw.githubusercontent.com/freelawproject/courts-db/",
        )
      ) {
        return new Response("[]");
      }
      const route = routes.get(url);
      const next = links.get(url);
      return route === undefined
        ? new Response("not found", { status: 404 })
        : Response.json(route(), {
            headers:
              next === undefined ? {} : { link: `<${next}>; rel="next"` },
          });
    },
  };
};

/** Resolution with no pin held, for the tests of a held pin's own resolver. */
const UNHELD = {};

const SNOWBALL_TAGS = [
  {
    tag: "v3.1.1",
    commit: sha("a"),
    at: CUTOFF_MS - 90 * DAY_MS,
    annotated: true,
  },
  {
    tag: "v3.2.0",
    commit: sha("b"),
    at: CUTOFF_MS - 40 * DAY_MS,
    annotated: false,
  },
  {
    tag: "v3.2.1",
    commit: sha("f"),
    at: CUTOFF_MS + DAY_MS,
    annotated: false,
  },
];

describe("pin resolution", () => {
  test("nothing moved: an unchanged upstream yields an empty plan", async () => {
    const plan = await resolvePlan(world(), PINS, NOW);
    expect(plan).toEqual({ cutoff: iso(CUTOFF_MS), bumps: [] });
  });

  test("the quarantine admits a release published exactly at the cutoff", async () => {
    const atCutoff = await resolvePlan(
      world({
        holidays: {
          "0.109": { at: CUTOFF_MS - 30 * DAY_MS },
          "0.110": { at: [CUTOFF_MS - 2 * DAY_MS, CUTOFF_MS] },
          "0.111": { at: CUTOFF_MS + 1 },
          "0.112rc1": { at: CUTOFF_MS - DAY_MS },
        },
      }),
      PINS,
      NOW,
    );
    expect(atCutoff.bumps).toEqual([
      {
        pin: "holidays",
        from: "0.109",
        to: "0.110",
        publishedAt: iso(CUTOFF_MS),
      },
    ]);
  });

  test("the quarantine refuses a release one millisecond too young, a yanked one and one with a fresh file", async () => {
    const plan = await resolvePlan(
      world({
        holidays: {
          "0.109": { at: CUTOFF_MS - 30 * DAY_MS },
          "0.110": { at: CUTOFF_MS - DAY_MS, yanked: true },
          "0.111": { at: [CUTOFF_MS - 9 * DAY_MS, CUTOFF_MS + 1] },
          "0.112": { at: CUTOFF_MS + 1 },
        },
      }),
      PINS,
      NOW,
    );
    expect(plan.bumps).toEqual([]);
  });

  test("Snowball takes the newest quarantined tag with its commit, never a fresher one", async () => {
    const plan = await resolvePlan(
      world({ tags: SNOWBALL_TAGS, snowballMain: settled(sha("b")) }),
      PINS,
      NOW,
      UNHELD,
    );
    expect(plan.bumps).toEqual([
      {
        pin: "snowball",
        from: PINS.snowball,
        to: { release: "v3.2.0", commit: sha("b") },
        publishedAt: iso(CUTOFF_MS - 40 * DAY_MS),
      },
    ]);
  });

  test("a backdated Snowball tag whose commit reached the branch after the cutoff waits", async () => {
    const plan = await resolvePlan(
      world({
        tags: SNOWBALL_TAGS,
        compare: {
          [`snowballstem/snowball ${sha("b")}...${sha("a")}`]: "behind",
        },
      }),
      PINS,
      NOW,
      UNHELD,
    );
    expect(plan.bumps).toEqual([]);
  });

  test("a pinned tag that now resolves to a different commit fails the whole plan", async () => {
    const moved = world({
      holidays: {
        "0.109": { at: CUTOFF_MS - 30 * DAY_MS },
        "0.110": { at: CUTOFF_MS - DAY_MS },
      },
      tags: [
        {
          tag: "v3.1.1",
          commit: sha("9"),
          at: CUTOFF_MS - 90 * DAY_MS,
          annotated: true,
        },
      ],
    });
    expect(
      await rejectionOf(resolvePlan(moved, PINS, NOW, UNHELD)),
    ).toMatchObject({
      message: expect.stringMatching(/the tag moved/u),
    });
  });

  test("a held pin is never resolved, so a data refresh never carries its move", async () => {
    const plan = await resolvePlan(
      world({
        holidays: {
          "0.109": { at: CUTOFF_MS - 30 * DAY_MS },
          "0.110": { at: CUTOFF_MS - DAY_MS },
        },
        tags: SNOWBALL_TAGS,
        snowballMain: settled(sha("b")),
        failing:
          "https://api.github.com/repos/snowballstem/snowball/git/matching-refs/tags/v?per_page=100&page=1",
      }),
      PINS,
      NOW,
      { snowball: "held for this test" },
    );
    expect(plan.bumps.map(({ pin }) => pin)).toEqual(["holidays"]);
  });

  test("the stemmer release is held by default, with the reason the body gives", async () => {
    const plan = await resolvePlan(
      world({ tags: SNOWBALL_TAGS, snowballMain: settled(sha("b")) }),
      PINS,
      NOW,
    );
    expect(plan.bumps).toEqual([]);
    expect(PIN_HOLDS.snowball).toMatch(/full search reindex/u);
    const body = renderBody(
      {
        cutoff: iso(CUTOFF_MS),
        bumps: [
          {
            pin: "holidays",
            from: "0.109",
            to: "0.110",
            publishedAt: iso(CUTOFF_MS),
          },
        ],
      },
      [],
    );
    expect(body).toContain(`- Snowball: ${String(PIN_HOLDS.snowball)}`);
    expect(
      renderBody({ cutoff: iso(CUTOFF_MS), bumps: [] }, [], UNHELD),
    ).not.toContain("Held");
  });

  test("an upstream API error fails the whole plan, so no other pin moves", async () => {
    const failing = world({
      holidays: {
        "0.109": { at: CUTOFF_MS - 30 * DAY_MS },
        "0.110": { at: CUTOFF_MS - DAY_MS },
      },
      failing:
        "https://api.github.com/repos/freelawproject/reporters-db/git/ref/heads/main",
    });
    expect(await rejectionOf(resolvePlan(failing, PINS, NOW))).toMatchObject({
      message: expect.stringMatching(/answered 502/u),
    });
  });

  test("a branch pin moves to the branch as GitHub recorded it at the cutoff", async () => {
    const plan = await resolvePlan(
      world({
        reporters: {
          head: sha("1"),
          pushes: [
            { at: CUTOFF_MS + DAY_MS, after: sha("1") },
            { at: CUTOFF_MS - DAY_MS, after: sha("3") },
            { at: CUTOFF_MS - 9 * DAY_MS, after: sha("e") },
          ],
        },
        compare: {
          [`freelawproject/reporters-db ${sha("e")}...${sha("1")}`]: "ahead",
          [`freelawproject/reporters-db ${sha("e")}...${sha("3")}`]: "ahead",
          [`freelawproject/reporters-db ${sha("3")}...${sha("1")}`]: "ahead",
        },
      }),
      PINS,
      NOW,
    );
    expect(plan.bumps).toEqual([
      {
        pin: "reporters-db",
        from: PINS.reportersDb,
        to: sha("3"),
        publishedAt: iso(CUTOFF_MS - DAY_MS).replace(/\.\d+Z$/u, "Z"),
      },
    ]);
  });

  test("the cutoff is found past the first page of activity, by its cursor", async () => {
    const fresh = Array.from({ length: 150 }, (_, index) => ({
      at: CUTOFF_MS + (150 - index) * 60_000,
      after: sha("1"),
    }));
    const plan = await resolvePlan(
      world({
        reporters: {
          head: sha("1"),
          pushes: [...fresh, { at: CUTOFF_MS - DAY_MS, after: sha("3") }],
          pageSize: 100,
        },
        compare: {
          [`freelawproject/reporters-db ${sha("e")}...${sha("1")}`]: "ahead",
          [`freelawproject/reporters-db ${sha("e")}...${sha("3")}`]: "ahead",
          [`freelawproject/reporters-db ${sha("3")}...${sha("1")}`]: "ahead",
        },
      }),
      PINS,
      NOW,
    );
    expect(plan.bumps.map(({ to }) => to)).toEqual([sha("3")]);
  });

  test("a cutoff head that a later force push abandoned fails the whole plan", async () => {
    // Pin e, history at the cutoff e -> 3, live history e -> 1.
    const rewritten = world({
      reporters: {
        head: sha("1"),
        pushes: [
          { at: CUTOFF_MS + DAY_MS, after: sha("1") },
          { at: CUTOFF_MS - DAY_MS, after: sha("3") },
        ],
      },
      compare: {
        [`freelawproject/reporters-db ${sha("e")}...${sha("1")}`]: "ahead",
        [`freelawproject/reporters-db ${sha("e")}...${sha("3")}`]: "ahead",
        [`freelawproject/reporters-db ${sha("3")}...${sha("1")}`]: "diverged",
      },
    });
    expect(await rejectionOf(resolvePlan(rewritten, PINS, NOW))).toMatchObject({
      message: expect.stringMatching(
        /at the cutoff .* is no longer in its history/u,
      ),
    });
  });

  test("a commit pushed after the cutoff waits, whatever date it carries", async () => {
    const plan = await resolvePlan(
      world({
        reporters: {
          head: sha("1"),
          pushes: [
            { at: CUTOFF_MS + 60_000, after: sha("1") },
            { at: CUTOFF_MS - 9 * DAY_MS, after: sha("e") },
          ],
        },
        compare: {
          [`freelawproject/reporters-db ${sha("e")}...${sha("1")}`]: "ahead",
        },
      }),
      PINS,
      NOW,
    );
    expect(plan.bumps).toEqual([]);
  });

  test("a branch pin never moves backwards and fails when it left the branch", async () => {
    const behind = await resolvePlan(
      world({
        reporters: {
          head: sha("e"),
          pushes: [{ at: CUTOFF_MS - DAY_MS, after: sha("3") }],
        },
        compare: {
          [`freelawproject/reporters-db ${sha("e")}...${sha("3")}`]: "behind",
        },
      }),
      PINS,
      NOW,
    );
    expect(behind.bumps).toEqual([]);
    // Rewound: the live branch no longer contains the pin.
    const rewound = world({
      reporters: settled(sha("3")),
      compare: {
        [`freelawproject/reporters-db ${sha("e")}...${sha("3")}`]: "behind",
      },
    });
    expect(await rejectionOf(resolvePlan(rewound, PINS, NOW))).toMatchObject({
      message: expect.stringMatching(/is no longer in the main history/u),
    });
    const diverged = world({
      reporters: {
        head: sha("1"),
        pushes: [{ at: CUTOFF_MS - DAY_MS, after: sha("3") }],
      },
      compare: {
        [`freelawproject/reporters-db ${sha("e")}...${sha("1")}`]: "ahead",
        [`freelawproject/reporters-db ${sha("e")}...${sha("3")}`]: "diverged",
      },
    });
    expect(await rejectionOf(resolvePlan(diverged, PINS, NOW))).toMatchObject({
      message: expect.stringMatching(/is not on the main history/u),
    });
  });

  test("a courts-db move records the digest of the file at the new commit", async () => {
    const plan = await resolvePlan(
      world({
        courts: settled(sha("5")),
        compare: {
          [`freelawproject/courts-db ${sha("c")}...${sha("5")}`]: "ahead",
        },
      }),
      PINS,
      NOW,
    );
    expect(plan.bumps).toEqual([
      {
        pin: "courts-db",
        from: PINS.courtsDb.commit,
        to: sha("5"),
        publishedAt: iso(CUTOFF_MS - DAY_MS).replace(/\.\d+Z$/u, "Z"),
        // SHA-256 of "[]".
        courtsJsonSha256:
          "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945",
      },
    ]);
  });

  test("versions order numerically", () => {
    expect(compareVersions("0.110", "0.109")).toBe(1);
    expect(compareVersions("0.11.2", "0.110")).toBe(-1);
    expect(compareVersions("v3.10.0", "v3.9.9")).toBe(1);
    expect(compareVersions("0.109", "0.109.0")).toBe(0);
  });
});

describe("the committed pins", () => {
  test("each pin constant is found exactly once in its source", async () => {
    const pins = readCurrentPins(await readSourceTexts());
    expect(pins.holidays).toMatch(/^\d+\.\d+$/u);
    expect(pins.snowball.release).toMatch(/^v\d+\.\d+\.\d+$/u);
    expect(pins.snowball.commit).toMatch(/^[0-9a-f]{40}$/u);
    expect(pins.courtsDb.commit).toMatch(/^[0-9a-f]{40}$/u);
    expect(pins.courtsDb.digest).toMatch(/^[0-9a-f]{64}$/u);
    expect(pins.reportersDb).toMatch(/^[0-9a-f]{40}$/u);
  });

  test("a holiday bump locks the new pin before export and publishes its lock", () => {
    const plan: Plan = {
      cutoff: iso(CUTOFF_MS),
      bumps: [
        {
          pin: "holidays",
          from: PINS.holidays,
          to: "9.999",
          publishedAt: iso(CUTOFF_MS),
        },
      ],
    };
    const script = "packages/deadlines/scripts/export-holidays.py";
    const [generator, tests] = regenerationJobs(plan);
    expect(generator?.steps).toEqual([
      ["uv", "lock", "--no-build", "--script", script],
      ["uv", "run", "--locked", "--no-build", "--script", script],
      ["bun", "scripts/generate-holidays.ts", "--write"],
    ]);
    expect(tests?.kind).toBe("tests");
    const lock = `${script}.lock`;
    expect(regeneratedFiles(plan, [{ status: " M", file: lock }])).toEqual([
      lock,
    ]);
    expect(() =>
      regeneratedFiles({ ...plan, bumps: [] }, [{ status: " M", file: lock }]),
    ).toThrow("no moved pin owns");
  });

  test("a plan rewrites only the pin values, and all of them or none", async () => {
    const texts = await readSourceTexts();
    const current = readCurrentPins(texts);
    const plan: Plan = {
      cutoff: iso(CUTOFF_MS),
      bumps: [
        {
          pin: "holidays",
          from: current.holidays,
          to: "9.999",
          publishedAt: iso(CUTOFF_MS),
        },
        {
          pin: "snowball",
          from: current.snowball,
          to: { release: "v9.9.9", commit: sha("b") },
          publishedAt: iso(CUTOFF_MS),
        },
        {
          pin: "courts-db",
          from: current.courtsDb.commit,
          to: sha("5"),
          publishedAt: iso(CUTOFF_MS),
          courtsJsonSha256: "f".repeat(64),
        },
        {
          pin: "reporters-db",
          from: current.reportersDb,
          to: sha("6"),
          publishedAt: iso(CUTOFF_MS),
        },
      ],
    };
    const changed = applyPlan(plan, texts);
    expect(readCurrentPins(new Map([...texts, ...changed]))).toEqual({
      holidays: "9.999",
      snowball: { release: "v9.9.9", commit: sha("b") },
      courtsDb: { commit: sha("5"), digest: "f".repeat(64) },
      reportersDb: sha("6"),
    });
    for (const [file, text] of changed) {
      const before = texts.get(file)?.split("\n") ?? [];
      const after = text.split("\n");
      expect(after).toHaveLength(before.length);
      expect(
        after.filter((line, at) => line !== before[at]).length,
      ).toBeLessThanOrEqual(2);
    }
    expect(() =>
      applyPlan(
        {
          ...plan,
          bumps: [
            ...plan.bumps.slice(0, 3),
            {
              pin: "reporters-db",
              from: sha("0"),
              to: sha("6"),
              publishedAt: iso(CUTOFF_MS),
            },
          ],
        },
        texts,
      ),
    ).toThrow(/the plan moves it from/u);
  });
});

describe("plan and report hygiene", () => {
  const plan: Plan = {
    cutoff: iso(CUTOFF_MS),
    bumps: [
      {
        pin: "snowball",
        from: PINS.snowball,
        to: { release: "v3.2.0", commit: sha("b") },
        publishedAt: iso(CUTOFF_MS - DAY_MS),
      },
      {
        pin: "reporters-db",
        from: PINS.reportersDb,
        to: sha("6"),
        publishedAt: iso(CUTOFF_MS - DAY_MS),
      },
    ],
  };

  test("a plan carries only validated tags, versions and full commit SHAs", () => {
    expect(parsePlan(structuredClone(plan))).toEqual(plan);
    const tampered = (change: (draft: Record<string, unknown>) => void) => {
      const draft: { cutoff: string; bumps: Record<string, unknown>[] } = {
        cutoff: plan.cutoff,
        bumps: plan.bumps.map((bump) => ({ ...bump })),
      };
      const [first] = draft.bumps;
      if (first !== undefined) {
        change(first);
      }
      return () => parsePlan(draft);
    };
    expect(
      tampered((bump) => {
        bump["to"] = { release: "v3.2.0$(id)", commit: sha("b") };
      }),
    ).toThrow(/snowball to release is not a valid value/u);
    expect(
      tampered((bump) => {
        bump["to"] = { release: "v3.2.0", commit: "main" };
      }),
    ).toThrow(/snowball to commit is not a valid value/u);
    expect(
      tampered((bump) => {
        bump["pin"] = "other";
      }),
    ).toThrow(/unknown pin "other"/u);
  });

  test("the body links every move to its upstream comparison and lists failures", () => {
    const failures = parseFailures(
      { failures: [{ label: "@stll/api-contract tests" }] },
      plan,
    );
    const body = renderBody(plan, failures);
    expect(body).toContain(
      "[v3.1.1...v3.2.0](https://github.com/snowballstem/snowball/compare/v3.1.1...v3.2.0)",
    );
    expect(body).toContain(
      `(https://github.com/freelawproject/reporters-db/compare/${PINS.reportersDb}...${sha("6")})`,
    );
    expect(body).toContain("stays a draft");
    expect(body).toContain(REVIEW_REQUIRED);
    expect(
      renderBody(
        { ...plan, bumps: plan.bumps.filter(({ pin }) => pin !== "snowball") },
        [],
      ),
    ).not.toContain(REVIEW_REQUIRED);
    expect(body).toContain("- @stll/api-contract tests (reporters-db)");
    expect(renderBody(plan, [])).not.toContain("draft");
    expect(() =>
      parseFailures({ failures: [{ label: "made up" }] }, plan),
    ).toThrow(/unknown failed job/u);
  });

  test("regenerated files are confined to what the moved pins generate", () => {
    expect(
      regeneratedFiles(plan, [
        { status: " M", file: "scripts/generate-snowball-stemmers.ts" },
        {
          status: " M",
          file: "packages/legal-morphology/src/snowball/czech.gen.ts",
        },
        {
          status: " M",
          file: "packages/legal-morphology/src/snowball/__fixtures__/czech.conformance.txt",
        },
        {
          status: " M",
          file: "packages/api-contract/src/us-reporters.LICENSE",
        },
      ]),
    ).toEqual([
      "packages/legal-morphology/src/snowball/czech.gen.ts",
      "packages/legal-morphology/src/snowball/__fixtures__/czech.conformance.txt",
      "packages/api-contract/src/us-reporters.LICENSE",
    ]);
    for (const change of [
      {
        status: " M",
        file: "packages/api-contract/src/us-courts.generated.ts",
      },
      { status: "??", file: "packages/legal-morphology/src/stem.ts" },
      {
        status: " D",
        file: "packages/legal-morphology/src/snowball/czech.gen.ts",
      },
    ]) {
      expect(() => regeneratedFiles(plan, [change]), change.file).toThrow(
        /which no moved pin owns/u,
      );
    }
  });
});

describe("the refresh workflow", () => {
  const jobSchema = v.looseObject({
    if: v.optional(v.string()),
    permissions: v.optional(v.record(v.string(), v.string())),
    steps: v.array(
      v.looseObject({
        name: v.optional(v.string()),
        run: v.optional(v.string()),
        uses: v.optional(v.string()),
        with: v.optional(v.record(v.string(), v.unknown())),
      }),
    ),
  });
  type Job = v.InferOutput<typeof jobSchema>;
  const workflow = v.parse(
    v.looseObject({ jobs: v.record(v.string(), jobSchema) }),
    Bun.YAML.parse(
      readFileSync(
        new URL(
          "../.github/workflows/refresh-upstream-pins.yml",
          import.meta.url,
        ),
        "utf-8",
      ),
    ),
  );
  const job = (name: string): Job =>
    workflow.jobs[name] ?? expect.unreachable(`missing job ${name}`);

  test("resolution needs no install, so a run where nothing moved stays cheap", () => {
    const resolve = job("resolve");
    expect(resolve.permissions).toEqual({ contents: "read" });
    expect(JSON.stringify(resolve.steps)).not.toMatch(
      /bun (?:ci|install)|setup-bun-cached/u,
    );
    expect(job("regenerate").if).toBe("needs.resolve.outputs.moved == 'true'");
  });

  test("upstream code runs without write access, secrets or a saved cache", () => {
    const regenerate = job("regenerate");
    expect(regenerate.permissions).toEqual({ contents: "read" });
    expect(JSON.stringify(regenerate)).not.toContain("secrets.");
    const bun = regenerate.steps.filter((step) =>
      step.uses?.startsWith("oven-sh/setup-bun@"),
    );
    expect(bun.map((step) => step.with?.["no-cache"])).toEqual([true]);
    expect(JSON.stringify(regenerate.steps)).not.toMatch(
      /setup-bun-cached|ci-install|ci-store-save|actions\/cache/u,
    );
  });

  test("only a refresh of main publishes, never a dry run or a pull request", () => {
    const publish = job("publish");
    for (const condition of [
      "github.ref == 'refs/heads/main'",
      "github.event_name != 'pull_request'",
      "!inputs.dry_run",
      "needs.resolve.outputs.moved == 'true'",
    ]) {
      expect(publish.if).toContain(condition);
    }
    expect(publish.permissions).toEqual({ contents: "read", actions: "read" });
    // The publishing job runs only this repository's script, jq and gh;
    // nothing it downloads is executed.
    for (const step of publish.steps) {
      expect(step.run ?? "").not.toMatch(
        /\bbun (?:run|test|ci|install)\b|generate-|python/u,
      );
    }
  });
});
