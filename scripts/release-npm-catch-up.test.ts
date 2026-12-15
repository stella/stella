import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import * as v from "valibot";

import {
  CLI_PUBLISH_JOB,
  collectCatchUpState,
  decideCatchUp,
  PENDING_JOB,
  resolvePublicationTag,
  tagForPublication,
} from "./release-npm-catch-up.mjs";

const run = (
  overrides: Partial<{
    id: number;
    event: string;
    status: string;
    conclusion: string | null;
    created_at: string;
    updated_at: string;
  }> = {},
) => ({
  id: 1,
  event: "workflow_run",
  status: "completed",
  conclusion: "success",
  created_at: "2026-01-01T10:00:00Z",
  updated_at: "2026-01-01T10:10:00Z",
  ...overrides,
});

const releaseDone = run({
  event: "push",
  created_at: "2026-01-01T09:00:00Z",
  updated_at: "2026-01-01T09:40:00Z",
});

describe("decideCatchUp", () => {
  test("waits while the final release run is going, although the pull request merged and npm lacks the version", () => {
    // The release pull request now merges right after finalization, before
    // the final release run starts the release's own publication. Dispatching
    // here would publish beside that publication.
    expect(
      decideCatchUp({
        releasePullMerged: true,
        releaseRun: run({
          event: "push",
          status: "in_progress",
          conclusion: null,
        }),
        publications: [],
        npmStatus: 404,
      }),
    ).toMatchObject({ dispatch: false });
  });

  test("waits while the release's own publication is going", () => {
    expect(
      decideCatchUp({
        releasePullMerged: true,
        releaseRun: releaseDone,
        publications: [
          {
            ...run({ status: "in_progress", conclusion: null }),
            awaitedReleasePull: false,
            publishedCli: false,
          },
        ],
        npmStatus: 404,
      }),
    ).toMatchObject({ dispatch: false });
  });

  test("waits until the release's own publication has started", () => {
    expect(
      decideCatchUp({
        releasePullMerged: true,
        releaseRun: releaseDone,
        publications: [],
        npmStatus: 404,
      }),
    ).toMatchObject({ dispatch: false });
  });

  test("leaves a publication that passed its source check to its own alert", () => {
    expect(
      decideCatchUp({
        releasePullMerged: true,
        releaseRun: releaseDone,
        publications: [
          {
            ...run({ conclusion: "failure" }),
            awaitedReleasePull: false,
            publishedCli: false,
          },
        ],
        npmStatus: 404,
      }),
    ).toMatchObject({ dispatch: false });
  });

  test("dispatches once the own publication waited and the pull request merged", () => {
    expect(
      decideCatchUp({
        releasePullMerged: true,
        releaseRun: releaseDone,
        publications: [
          {
            ...run(),
            awaitedReleasePull: true,
            publishedCli: false,
          },
        ],
        npmStatus: 404,
      }),
    ).toMatchObject({ dispatch: true });
  });

  test("does nothing before the pull request merged", () => {
    expect(
      decideCatchUp({
        releasePullMerged: false,
        releaseRun: releaseDone,
        publications: [
          {
            ...run(),
            awaitedReleasePull: true,
            publishedCli: false,
          },
        ],
        npmStatus: 404,
      }),
    ).toMatchObject({ dispatch: false });
  });

  test("does nothing when npm serves the version or a manual CLI publication succeeded", () => {
    const waited = {
      ...run(),
      awaitedReleasePull: true,
      publishedCli: false,
    };
    expect(
      decideCatchUp({
        releasePullMerged: true,
        releaseRun: releaseDone,
        publications: [waited],
        npmStatus: 200,
      }),
    ).toMatchObject({ dispatch: false });
    expect(
      decideCatchUp({
        releasePullMerged: true,
        releaseRun: releaseDone,
        publications: [
          waited,
          {
            ...run({ id: 2, event: "workflow_dispatch" }),
            awaitedReleasePull: false,
            publishedCli: true,
          },
        ],
        npmStatus: 404,
      }),
    ).toMatchObject({ dispatch: false });
  });

  test("a successful manual run that published no CLI is no evidence", () => {
    // A dry run or a run for other packages succeeds with the CLI job skipped.
    expect(
      decideCatchUp({
        releasePullMerged: true,
        releaseRun: releaseDone,
        publications: [
          {
            ...run(),
            awaitedReleasePull: true,
            publishedCli: false,
          },
          {
            ...run({ id: 2, event: "workflow_dispatch" }),
            awaitedReleasePull: false,
            publishedCli: false,
          },
        ],
        npmStatus: 404,
      }),
    ).toMatchObject({ dispatch: true });
  });

  test("fails when npm does not answer", () => {
    expect(() =>
      decideCatchUp({
        releasePullMerged: true,
        releaseRun: releaseDone,
        publications: [
          {
            ...run(),
            awaitedReleasePull: true,
            publishedCli: false,
          },
        ],
        npmStatus: 503,
      }),
    ).toThrow("npm did not answer");
  });
});

describe("tagForPublication", () => {
  const releaseRuns = [
    {
      ...run({ event: "push", updated_at: "2026-01-01T09:40:00Z" }),
      head_branch: "v1.2.3",
    },
    {
      ...run({ event: "push", updated_at: "2026-01-01T09:45:00Z" }),
      head_branch: "v1.2.4-rc.1",
    },
    {
      ...run({ event: "push", updated_at: "2026-01-01T11:00:00Z" }),
      head_branch: "v1.2.4",
    },
    {
      ...run({
        event: "workflow_dispatch",
        updated_at: "2026-01-01T09:50:00Z",
      }),
      head_branch: "main",
      display_title: "Release Artifacts v1.2.5-rc.1",
    },
    {
      ...run({
        event: "workflow_dispatch",
        updated_at: "2026-01-01T12:00:00Z",
      }),
      head_branch: "main",
      display_title: "Release Artifacts v1.2.5",
    },
  ];

  test("names the newest final tag whose release run completed before the publication", () => {
    expect(tagForPublication(releaseRuns, "2026-01-01T09:41:00Z")).toBe(
      "v1.2.3",
    );
    expect(tagForPublication(releaseRuns, "2026-01-01T11:00:30Z")).toBe(
      "v1.2.4",
    );
  });

  test("names the tag of a release run dispatched on main", () => {
    expect(tagForPublication(releaseRuns, "2026-01-01T12:00:30Z")).toBe(
      "v1.2.5",
    );
  });

  test("names nothing before any final release run completed", () => {
    expect(tagForPublication(releaseRuns, "2026-01-01T09:00:00Z")).toBeNull();
  });

  test("reads completed release runs of both triggers for the publication's tag", async () => {
    const queries: unknown[] = [];
    const github = {
      rest: {
        actions: {
          listWorkflowRuns: async (options: { event: string }) => {
            queries.push(options);
            return {
              data: {
                workflow_runs: releaseRuns.filter(
                  ({ event }) => event === options.event,
                ),
              },
            };
          },
        },
      },
    };
    expect(
      await resolvePublicationTag({
        github,
        context: { repo: { owner: "owner", repo: "repo" } },
        createdAt: "2026-01-01T09:41:00Z",
      }),
    ).toBe("v1.2.3");
    expect(queries).toEqual(
      ["push", "workflow_dispatch"].map((event) =>
        expect.objectContaining({
          workflow_id: "release.yml",
          event,
          status: "completed",
        }),
      ),
    );
  });
});

test("the publication workflow names the jobs the catch-up reads", () => {
  const { jobs } = v.parse(
    v.object({
      jobs: v.record(
        v.string(),
        v.object({
          name: v.optional(v.string()),
          if: v.optional(v.string()),
        }),
      ),
    }),
    Bun.YAML.parse(
      readFileSync(
        path.join(import.meta.dir, "../.github/workflows/publish-npm.yml"),
        "utf-8",
      ),
    ),
  );
  const named = (name: string) =>
    Object.values(jobs).filter((job) => job.name === name);
  expect(named(CLI_PUBLISH_JOB)).toHaveLength(1);
  expect(named(PENDING_JOB)).toHaveLength(1);
  expect(named(PENDING_JOB).at(0)?.if).toContain(
    "outputs.awaits_release_pull == 'true'",
  );
});

describe("collectCatchUpState", () => {
  const manifest = {
    content: Buffer.from(JSON.stringify({ version: "8.6.0" })).toString(
      "base64",
    ),
    encoding: "base64",
  };

  const client = ({
    releaseRuns,
    dispatchedReleaseRuns = [],
    publishRuns,
    pendingConclusion,
    jobsOf = () => [{ name: PENDING_JOB, conclusion: pendingConclusion }],
  }: {
    releaseRuns: ReturnType<typeof run>[];
    dispatchedReleaseRuns?: (ReturnType<typeof run> & {
      display_title: string;
    })[];
    publishRuns: ReturnType<typeof run>[];
    pendingConclusion: string;
    jobsOf?: (runId: number) => { name: string; conclusion: string }[];
  }) => {
    const publishQueries: unknown[] = [];
    const github = {
      rest: {
        pulls: {
          list: async () => ({ data: [{ merged_at: "2026-01-01T09:10:00Z" }] }),
        },
        actions: {
          listWorkflowRuns: async (options: {
            workflow_id: string;
            event?: string;
          }) => {
            if (options.workflow_id === "publish-npm.yml") {
              publishQueries.push(options);
              return { data: { workflow_runs: publishRuns } };
            }
            return {
              data: {
                workflow_runs:
                  options.event === "workflow_dispatch"
                    ? dispatchedReleaseRuns
                    : releaseRuns,
              },
            };
          },
          listJobsForWorkflowRun: async (options: { run_id: number }) => ({
            data: { jobs: jobsOf(options.run_id) },
          }),
        },
        repos: { getContent: async () => ({ data: manifest }) },
      },
    };
    return { github, publishQueries };
  };

  const context = { repo: { owner: "owner", repo: "repo" } };

  test("reads no publication while the release run is going", async () => {
    const { github, publishQueries } = client({
      releaseRuns: [
        run({ event: "push", status: "in_progress", conclusion: null }),
      ],
      publishRuns: [],
      pendingConclusion: "skipped",
    });
    const state = await collectCatchUpState({
      github,
      context,
      tag: "v1.2.3",
      fetchStatus: async () => 404,
    });
    expect(publishQueries).toEqual([]);
    expect(decideCatchUp(state)).toMatchObject({ dispatch: false });
    expect(state.version).toBe("8.6.0");
  });

  test("waits for a dispatched release run that names the tag", async () => {
    const { github, publishQueries } = client({
      releaseRuns: [releaseDone],
      dispatchedReleaseRuns: [
        {
          ...run({
            id: 5,
            event: "workflow_dispatch",
            status: "in_progress",
            conclusion: null,
            created_at: "2026-01-01T10:00:00Z",
          }),
          display_title: "Release Artifacts v1.2.3",
        },
        {
          ...run({
            id: 6,
            event: "workflow_dispatch",
            status: "in_progress",
            conclusion: null,
            created_at: "2026-01-01T10:05:00Z",
          }),
          display_title: "Release Artifacts v1.2.4",
        },
      ],
      publishRuns: [],
      pendingConclusion: "success",
    });
    const state = await collectCatchUpState({
      github,
      context,
      tag: "v1.2.3",
      fetchStatus: async () => 404,
    });
    expect(state.releaseRun?.id).toBe(5);
    expect(publishQueries).toEqual([]);
    expect(decideCatchUp(state)).toMatchObject({ dispatch: false });
  });

  test("marks the release's own publication as refused from its source job", async () => {
    const { github } = client({
      releaseRuns: [releaseDone],
      publishRuns: [
        run({ id: 7, event: "push", created_at: "2026-01-01T09:41:00Z" }),
        run({
          id: 8,
          created_at: "2026-01-01T09:41:30Z",
        }),
      ],
      pendingConclusion: "success",
    });
    const state = await collectCatchUpState({
      github,
      context,
      tag: "v1.2.3",
      fetchStatus: async () => 404,
    });
    expect(
      state.publications.map(({ id, awaitedReleasePull }) => [
        id,
        awaitedReleasePull,
      ]),
    ).toEqual([[8, true]]);
    expect(decideCatchUp(state)).toMatchObject({ dispatch: true });
  });

  test("counts a manual run only when its CLI publication job succeeded", async () => {
    const own = run({
      id: 8,
      created_at: "2026-01-01T09:41:30Z",
    });
    const manual = run({
      id: 9,
      event: "workflow_dispatch",
      created_at: "2026-01-01T09:50:00Z",
    });
    const read = async (cliConclusion: string) => {
      const { github } = client({
        releaseRuns: [releaseDone],
        publishRuns: [own, manual],
        pendingConclusion: "success",
        jobsOf: (runId) =>
          runId === own.id
            ? [{ name: PENDING_JOB, conclusion: "success" }]
            : [
                { name: PENDING_JOB, conclusion: "skipped" },
                {
                  name: `${CLI_PUBLISH_JOB} / Publish packages`,
                  conclusion: cliConclusion,
                },
              ],
      });
      return collectCatchUpState({
        github,
        context,
        tag: "v1.2.3",
        fetchStatus: async () => 404,
      });
    };
    const dryRun = await read("skipped");
    expect(
      dryRun.publications.map(({ id, publishedCli }) => [id, publishedCli]),
    ).toEqual([
      [8, false],
      [9, false],
    ]);
    expect(decideCatchUp(dryRun)).toMatchObject({ dispatch: true });
    const published = await read("success");
    expect(
      published.publications.map(({ id, publishedCli }) => [id, publishedCli]),
    ).toEqual([
      [8, false],
      [9, true],
    ]);
    expect(decideCatchUp(published)).toMatchObject({ dispatch: false });
  });
});
