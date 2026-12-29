import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import * as v from "valibot";

import {
  decide,
  type MergeQueue,
  parseMergeQueue,
  type QueueReader,
  runTrial,
  SETTLE_MS,
  TRIAL_END,
  trialMode,
  watchFollowers,
} from "./failed-queue-entry";
import { evaluate } from "./github-expression";

type Job = { name: string; conclusion: string | null };

const MAIN = "main-head";
const RUN = { id: 900, head: "head-900", url: "https://example.test/900" };
const passed: Job = { name: "ci-plan", conclusion: "success" };
const running: Job = { name: "ci-tests (web)", conclusion: null };

/** A queue whose third entry failed: two healthy ones ahead, two behind. */
const fixture = () => {
  const ids = [700, 800, RUN.id, 1000, 1100];
  const queue: MergeQueue = {
    mainHead: MAIN,
    entries: ids.map((id, index) => ({
      id: `entry-${id}`,
      pullRequestId: `pull-${id}`,
      number: id,
      position: index + 1,
      state: id === RUN.id ? "UNMERGEABLE" : "AWAITING_CHECKS",
      group: {
        base: index === 0 ? MAIN : `head-${ids.at(index - 1) ?? ""}`,
        head: `head-${id}`,
      },
    })),
  };
  const runs = new Map(
    ids.map((id) => [
      `head-${id}`,
      [{ id, conclusion: id === RUN.id ? "cancelled" : null }],
    ]),
  );
  const jobs = new Map<number, Job[]>(ids.map((id) => [id, [passed, running]]));
  jobs.set(RUN.id, [
    { name: "ci-result", conclusion: "failure" },
    { name: "ci-tests (api-2)", conclusion: "failure" },
  ]);
  const read: QueueReader = {
    queue: () => queue,
    runs: (head) => runs.get(head) ?? [],
    jobs: (id) => jobs.get(id) ?? [],
  };
  const entry = (index: number) => {
    const found = queue.entries[index];
    return found ?? expect.unreachable(`no entry ${index}`);
  };
  return { queue, runs, jobs, read, entry };
};

// Merge-group runs of 22 to 28 December 2026. `ahead` lists each entry still
// ahead when the verdict fell: the seconds from the verdict to its first job
// that did not succeed (negative: before the verdict), or null if none did.
type Recorded = {
  run: number;
  job: string;
  ahead: ({ after: number; conclusion: "failure" | "cancelled" } | null)[];
  at0: "remove" | "keep";
  at90: "remove" | "keep";
};
const failure = (after: number) => ({ after, conclusion: "failure" as const });
const cancelled = (after: number) => ({
  after,
  conclusion: "cancelled" as const,
});
const removed = { at0: "remove", at90: "remove" } as const;
const settled = { at0: "remove", at90: "keep" } as const;
const RECORDED: Recorded[] = [
  // Only this entry was broken.
  {
    run: 52_330_605_257,
    job: "postgres-service-suites (6/8)",
    ahead: [null],
    ...removed,
  },
  {
    run: 52_293_665_522,
    job: "ci-tests (web)",
    ahead: [null, null, null, null, null, null],
    ...removed,
  },
  // The wait shows that an entry ahead fails too.
  {
    run: 51_145_150_627,
    job: "code-quality-web-rest (2)",
    ahead: [failure(69)],
    ...settled,
  },
  {
    run: 52_064_403_781,
    job: "postgres-service-suites (2/8)",
    ahead: [null, null, null, null, failure(67)],
    ...settled,
  },
  // A cancelled job ahead is unclear; its run failed minutes later.
  {
    run: 52_011_478_153,
    job: "e2e-production-shard (2)",
    ahead: [cancelled(-205), null],
    at0: "keep",
    at90: "keep",
  },
  // Known limit, removed too early: an entry ahead fails long after the wait,
  // or somebody takes it out.
  {
    run: 51_481_903_203,
    job: "database-migrations-check",
    ahead: [failure(1330)],
    ...removed,
  },
  {
    run: 51_453_082_823,
    job: "database-migrations-check",
    ahead: [null, null],
    ...removed,
  },
];

const replay = ({ run, job, ahead }: Recorded, at: number) => {
  const heads = [...ahead.map((_, index) => `ahead-${index}`), `run-${run}`];
  return decide(
    { id: run, head: `run-${run}`, url: "" },
    {
      queue: () => ({
        mainHead: MAIN,
        entries: heads.map((head, index) => ({
          id: head,
          pullRequestId: head,
          number: index + 1,
          position: index + 1,
          state: index === ahead.length ? "UNMERGEABLE" : "AWAITING_CHECKS",
          group: { base: heads[index - 1] ?? MAIN, head },
        })),
      }),
      runs: (head) => [{ id: heads.indexOf(head), conclusion: null }],
      jobs: (id) => {
        if (id === run) {
          return [{ name: job, conclusion: "failure" }];
        }
        const ended = ahead[id];
        return ended && ended.after <= at
          ? [passed, { name: job, conclusion: ended.conclusion }]
          : [passed, running];
      },
    },
  ).type;
};

test.each(RECORDED)("recorded run $run", (recorded) => {
  expect(replay(recorded, 0)).toBe(recorded.at0);
  expect(replay(recorded, SETTLE_MS / 1000)).toBe(recorded.at90);
});

describe("the decision", () => {
  test("names the failed job behind the aggregate and the built followers", () => {
    const { read, entry } = fixture();
    entry(4).group = null;
    expect(decide(RUN, read)).toMatchObject({
      type: "remove",
      entry: { number: 900, position: 3 },
      failedJob: "ci-tests (api-2)",
      followers: [{ number: 1000, head: "head-1000" }],
      queueLength: 5,
    });
  });

  type Fixture = ReturnType<typeof fixture>;
  const unclear: [string, (queue: Fixture) => void, string][] = [
    [
      "a rebuilt group",
      ({ entry }) => {
        entry(2).group = { base: "head-800", head: "rebuilt" };
      },
      "no longer in the queue",
    ],
    [
      "a state other than UNMERGEABLE",
      ({ entry }) => {
        entry(2).state = "AWAITING_CHECKS";
      },
      "as AWAITING_CHECKS",
    ],
    [
      "the first place",
      ({ queue }) => {
        queue.entries.splice(0, 2);
      },
      "first in the queue",
    ],
    [
      "an entry directly ahead that has just left",
      ({ queue }) => {
        queue.entries.splice(1, 1);
      },
      "being rebuilt",
    ],
    [
      "a first entry that has just left",
      ({ queue }) => {
        queue.entries.splice(0, 1);
      },
      "being rebuilt",
    ],
    [
      "an unmergeable entry ahead",
      ({ entry }) => {
        entry(0).state = "UNMERGEABLE";
      },
      "#700 ahead of #900 is unmergeable",
    ],
    [
      "a failed job ahead",
      ({ jobs }) => {
        jobs.set(800, [running, { name: "lint", conclusion: "failure" }]);
      },
      "#800 ahead of #900 is not known",
    ],
    [
      "an unsuccessful run ahead",
      ({ runs }) => {
        runs.set("head-700", [{ id: 700, conclusion: "cancelled" }]);
      },
      "#700 ahead of #900 is not known",
    ],
    [
      "no run ahead",
      ({ runs }) => {
        runs.delete("head-800");
      },
      "#800 ahead of #900 is not known",
    ],
    [
      "no failed job of its own",
      ({ jobs }) => {
        jobs.set(RUN.id, [{ name: "lint", conclusion: "cancelled" }]);
      },
      "no failed job",
    ],
  ];
  test.each(unclear)("keeps the entry on %s", (_, change, reason) => {
    const target = fixture();
    change(target);
    expect(decide(RUN, target.read)).toEqual({
      type: "keep",
      reason: expect.stringContaining(reason),
    });
  });
});

const clock = () => {
  let time = 0;
  const waits: number[] = [];
  return {
    waits,
    now: () => time,
    sleep: async (ms: number) => {
      waits.push(ms);
      time += ms;
    },
  };
};

/** Removes the failed entry; `rebuild` gives the followers new groups. */
const trial = (rebuild = true) => {
  const target = fixture();
  const dequeued: string[] = [];
  const time = clock();
  return {
    ...target,
    dequeued,
    time,
    run: async (
      step: "decide" | "remove",
      mode: ReturnType<typeof trialMode>,
    ) =>
      await runTrial({
        step,
        mode,
        run: RUN,
        read: target.read,
        clock: time,
        dequeue: ({ id }) => {
          dequeued.push(id);
          target.queue.entries.splice(2, 1);
          if (rebuild) {
            for (const entry of target.queue.entries.slice(2)) {
              entry.group = { base: "", head: `new-${entry.number}` };
              target.runs.set(entry.group.head, [{ id: 1, conclusion: null }]);
            }
          }
          return true;
        },
      }),
  };
};

describe("the trial", () => {
  test("is off without an exact variable value and after its end", () => {
    for (const value of [undefined, "", "off", "true", "REMOVE"]) {
      expect(trialMode(value, TRIAL_END - 1)).toBe("off");
    }
    for (const mode of ["observe", "remove"] as const) {
      expect(trialMode(mode, TRIAL_END - 1)).toBe(mode);
      expect(trialMode(mode, TRIAL_END)).toBe("off");
    }
  });

  test("only the removing step in remove mode removes", async () => {
    for (const [step, mode] of [
      ["decide", "off"],
      ["remove", "off"],
      ["decide", "observe"],
      ["remove", "observe"],
      ["decide", "remove"],
    ] as const) {
      const target = trial();
      const { next } = await target.run(step, mode);
      expect(target.dequeued).toEqual([]);
      expect(next).toBe(mode === "remove" ? "remove" : "stop");
    }
  });

  test("waits before it decides and says what it would remove", async () => {
    const target = trial();
    expect(await target.run("decide", "observe")).toEqual({
      line: "Would remove #900: `ci-tests (api-2)` failed in [run 900](https://example.test/900); place 3 of 5.",
      next: "stop",
    });
    expect(target.time.waits).toEqual([SETTLE_MS]);
  });

  test("removes this entry once and reports its followers", async () => {
    const target = trial();
    expect(await target.run("remove", "remove")).toEqual({
      line: "Removed #900: `ci-tests (api-2)` failed in [run 900](https://example.test/900); place 3 of 5; all 2 followers got a new run or left within 0 s.",
      next: "stop",
    });
    expect(target.dequeued).toEqual(["entry-900"]);
  });

  test("looks again before it removes", async () => {
    const target = trial();
    expect((await target.run("decide", "remove")).next).toBe("remove");
    target.entry(0).state = "UNMERGEABLE";
    expect((await target.run("remove", "remove")).next).toBe("stop");
    expect(target.dequeued).toEqual([]);
  });

  test("fails when a follower gets no new run within 3 minutes", async () => {
    const target = trial(false);
    const { line, next } = await target.run("remove", "remove");
    expect(next).toBe("fail");
    expect(line).toEndWith("no new run within 3 minutes for #1000, #1100.");
    expect(target.time.now()).toBe(180_000);
  });
});

test("a follower with a new group still waits for that group's run", async () => {
  const { queue, runs, read, entry } = fixture();
  const time = clock();
  entry(3).group = { base: "head-800", head: "new-1000" };
  const outcome = await watchFollowers(
    [{ number: 1000, head: "head-1000" }],
    {
      queue: () => {
        if (time.now() === 20_000) {
          runs.set("new-1000", [{ id: 1, conclusion: null }]);
        }
        return queue;
      },
      runs: read.runs,
    },
    time,
  );
  expect(outcome.type).toBe("rebuilt");
  expect(time.now()).toBe(20_000);
});

describe("the queue response", () => {
  const response = () => ({
    data: {
      repository: {
        ref: { target: { oid: MAIN } },
        mergeQueue: {
          entries: {
            pageInfo: { hasNextPage: false },
            nodes: [
              {
                id: "b",
                position: 2,
                state: "QUEUED",
                baseCommit: null,
                headCommit: null,
                pullRequest: { id: "pull-b", number: 2 },
              },
              {
                id: "a",
                position: 1,
                state: "MERGEABLE",
                baseCommit: { oid: MAIN },
                headCommit: { oid: "head-a" },
                pullRequest: { id: "pull-a", number: 1 },
              },
            ],
          },
        },
      },
    },
  });

  test("is ordered by place, with entries that have no group yet", () => {
    const { mainHead, entries } = parseMergeQueue(response());
    expect(mainHead).toBe(MAIN);
    expect(entries.map(({ number, group }) => [number, group])).toEqual([
      [1, { base: MAIN, head: "head-a" }],
      [2, null],
    ]);
  });

  test("is refused when it is an error or incomplete", () => {
    const longer = response();
    longer.data.repository.mergeQueue.entries.pageInfo.hasNextPage = true;
    for (const [refused, message] of [
      [longer, "longer than one page"],
      [{ ...response(), errors: [{ message: "timeout" }] }, "refused to read"],
      [{ data: { repository: { mergeQueue: null } } }, "no mergeQueue.entries"],
    ] as const) {
      expect(() => parseMergeQueue(refused)).toThrow(message);
    }
  });
});

test("the workflow runs only while the variable names a mode", () => {
  const workflow = v.parse(
    v.object({ jobs: v.object({ remove: v.object({ if: v.string() }) }) }),
    Bun.YAML.parse(
      readFileSync(
        new URL("../.github/workflows/failed-queue-entry.yml", import.meta.url),
        "utf-8",
      ),
    ),
  );
  const starts = (mode: string, conclusion = "cancelled") =>
    evaluate(workflow.jobs.remove.if, {
      values: {
        "github.repository": "stella/stella",
        "github.event.workflow_run.head_repository.full_name": "stella/stella",
        "github.event.workflow_run.path": ".github/workflows/ci.yml",
        "github.event.workflow_run.event": "merge_group",
        "github.event.workflow_run.conclusion": conclusion,
        "vars.STELLA_FAILED_QUEUE_ENTRY": mode,
      },
    });
  expect(["", "off", "observe", "remove"].map((mode) => starts(mode))).toEqual([
    false,
    false,
    true,
    true,
  ]);
  expect(starts("remove", "success")).toBe(false);
});
