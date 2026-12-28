import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import path from "node:path";
import * as v from "valibot";

import { CHAT_LOCAL_RUN_HARNESSES } from "@stll/api-contract/chat-run-target";
import { Temporal } from "@stll/time";

import { FIRST_ATTEMPT, type WorkflowRun } from "../core/workflows";
import {
  evidenceNote,
  type ExpectedTest,
  expectedTests,
  expiredGaps,
  harnessTag,
  LOCAL_RUN_EVIDENCE,
  LOCAL_RUN_EVIDENCE_ANNOTATION,
  localRunTags,
  MAX_GAP_DAYS,
  openGaps,
  RENDER_BUDGET_TAG,
  scenarioCells,
} from "../local-run/scenarios";
import {
  localRunReport,
  localRunVerdicts,
  unlistedTests,
} from "../local-run/verdict";

const EVIDENCE = Object.values(LOCAL_RUN_EVIDENCE);
/** A first attempt that passed and showed every evidence on `harness`. */
const passedOnceOn = (harness: ExpectedTest["harness"]) => ({
  status: "passed",
  annotations: EVIDENCE.map((evidence) => ({
    type: LOCAL_RUN_EVIDENCE_ANNOTATION,
    description: evidenceNote(harness, evidence),
  })),
});
/** A run of the suite in which every listed test passed. */
const passing = expectedTests().map(({ tag, harness }) => ({
  title: `${tag} on ${harness}`,
  tags: [tag, harnessTag(harness)],
  expectedStatus: "passed",
  results: [passedOnceOn(harness)],
}));

const FIRST_SEND = {
  tag: "@local-chat-first-send",
  harness: "codex",
} as const;
const passedOnce = passedOnceOn(FIRST_SEND.harness);
const isFirstSend = ({ tags }: { tags: readonly string[] }) =>
  tags.includes(FIRST_SEND.tag) &&
  tags.includes(harnessTag(FIRST_SEND.harness));
const firstSend =
  passing.find(isFirstSend) ?? panic("The list has no first send on Codex");
const others = passing.filter((run) => !isFirstSend(run));

const verdictOf = (runs: readonly WorkflowRun[]) =>
  localRunVerdicts([...others, ...runs]).filter(
    ({ result }) => result !== FIRST_ATTEMPT.passed,
  );

describe("the verdict of the local run suite", () => {
  test("passes only a run in which every listed test passed at once", () => {
    const report = localRunReport(passing);
    expect(report.passed).toBe(true);
    expect(report.lines).toContain("passed · @local-chat-first-send · codex");
  });

  test.each([
    ["missing", []],
    ["missing", [{ ...firstSend, results: [] }]],
    [
      "skipped",
      [
        {
          ...firstSend,
          expectedStatus: "skipped",
          results: [{ status: "skipped", annotations: [] }],
        },
      ],
    ],
    ["retried", [{ ...firstSend, results: [passedOnce, passedOnce] }]],
    [
      "failed",
      [{ ...firstSend, results: [{ ...passedOnce, status: "timedOut" }] }],
    ],
    // `test.fail`: it "passes" by failing.
    [
      "failed",
      [
        {
          ...firstSend,
          expectedStatus: "failed",
          results: [{ ...passedOnce, status: "failed" }],
        },
      ],
    ],
    ["duplicate", [firstSend, firstSend]],
  ] as const)("names a scenario %s and fails", (result, runs) => {
    expect(verdictOf(runs)).toEqual([
      { ...FIRST_SEND, result, missingEvidence: [] },
    ]);
    expect(localRunReport([...others, ...runs]).passed).toBe(false);
  });

  test("fails a passed test that did not show each evidence its entry names", () => {
    for (const evidence of EVIDENCE) {
      const annotations = passedOnce.annotations.filter(
        ({ description }) =>
          description !== evidenceNote(FIRST_SEND.harness, evidence),
      );
      expect(
        verdictOf([
          { ...firstSend, results: [{ ...passedOnce, annotations }] },
        ]),
      ).toEqual([
        {
          ...FIRST_SEND,
          result: FIRST_ATTEMPT.failed,
          missingEvidence: [evidence],
        },
      ]);
    }
  });

  test("a pass on one harness never counts for another", () => {
    const [failed] = verdictOf([
      { ...firstSend, tags: [FIRST_SEND.tag, harnessTag("claude-code")] },
    ]);
    expect(failed).toMatchObject({ ...FIRST_SEND, result: "missing" });
  });

  test("a test on two harnesses proves only the one that showed the evidence", () => {
    const both = {
      ...firstSend,
      tags: [...firstSend.tags, harnessTag("claude-code")],
    };
    const rest = passing.filter(({ tags }) => !tags.includes(FIRST_SEND.tag));
    expect(
      localRunVerdicts([...rest, both]).filter(
        ({ result }) => result !== FIRST_ATTEMPT.passed,
      ),
    ).toEqual([
      {
        tag: FIRST_SEND.tag,
        harness: "claude-code",
        result: FIRST_ATTEMPT.failed,
        missingEvidence: EVIDENCE,
      },
    ]);
  });

  test.each([
    ["no tag", []],
    ["no harness", [FIRST_SEND.tag]],
    ["an unknown scenario", ["@local-chat-nothing", "@agent-codex"]],
    ["an unknown harness", [FIRST_SEND.tag, "@agent-nothing"]],
    ["a harness its entry leaves open", [FIRST_SEND.tag, "@agent-antigravity"]],
    ["two scenarios", [...firstSend.tags, "@local-chat-steps"]],
    ["a budget that claims a harness", [RENDER_BUDGET_TAG, "@agent-codex"]],
  ])("a test with %s fails the run", (_name, tags) => {
    const run = { ...firstSend, title: "stray", tags };
    expect(unlistedTests([run])).toEqual([
      expect.stringContaining('No scenario lists "stray"'),
    ]);
    expect(localRunReport([...passing, run]).passed).toBe(false);
  });

  test("a render budget needs no scenario", () => {
    expect(unlistedTests([{ title: "b", tags: [RENDER_BUDGET_TAG] }])).toEqual(
      [],
    );
  });
});

describe("the list of local run scenarios", () => {
  test("each expected test has its own tag and harness", () => {
    const keys = expectedTests().map(({ tag, harness }) => `${tag} ${harness}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  test("refuses the tags of a test its entry does not expect", () => {
    expect(() =>
      localRunTags({
        group: "chat",
        scenario: "first-send",
        harnesses: ["antigravity"],
      }),
    ).toThrow("list no test");
    expect(() =>
      localRunTags({
        group: "capability",
        scenario: "steer",
        harnesses: ["codex"],
        case: "never",
      }),
    ).toThrow("list no test");
  });

  test("a scenario one harness proves for the others is proven on one", () => {
    const cells = scenarioCells();
    const unproven = cells.filter(
      ({ coverage, group, scenario }) =>
        coverage.type === "not-needed" &&
        coverage.because === "harness-independent" &&
        !cells.some(
          (cell) =>
            cell.group === group &&
            cell.scenario === scenario &&
            cell.coverage.type === "tested",
        ),
    );
    expect(unproven).toEqual([]);
  });

  test("a gap is over the day after its last one", () => {
    const gap = openGaps().at(0) ?? panic("The list has no open gap");
    const last = Temporal.PlainDate.from(gap.until);
    expect(expiredGaps([gap], last.toString())).toEqual([]);
    expect(expiredGaps([gap], last.add({ days: 1 }).toString())).toEqual([gap]);
  });

  // Time only brings a date closer, so the clock cannot fail this later on.
  test("no gap is open for longer than the limit", () => {
    const latest = Temporal.Now.plainDateISO("UTC").add({ days: MAX_GAP_DAYS });
    expect(
      openGaps().filter(
        ({ until }) =>
          Temporal.PlainDate.compare(Temporal.PlainDate.from(until), latest) >
          0,
      ),
    ).toEqual([]);
  });
});

type ListedSuite = {
  specs: { title: string; tags: string[] }[];
  suites?: ListedSuite[] | undefined;
};
const listedSuite: v.GenericSchema<ListedSuite> = v.object({
  specs: v.array(v.object({ title: v.string(), tags: v.array(v.string()) })),
  suites: v.optional(v.array(v.lazy(() => listedSuite))),
});
const listing = v.object({
  suites: v.array(listedSuite),
  errors: v.array(v.unknown()),
});
const specsOf = ({ specs, suites = [] }: ListedSuite): ListedSuite["specs"] => [
  ...specs,
  ...suites.flatMap(specsOf),
];

/** Loads the suite's real files and starts none of their tests. */
const listSuite = (reporter: string) => {
  // `bun test --parallel` sets JEST_WORKER_ID, and Playwright declares no test
  // in a process that has it.
  const { JEST_WORKER_ID: _workerId, ...environment } = process.env;
  return Bun.spawnSync(
    [
      process.execPath,
      "--bun",
      "playwright",
      "test",
      "--config",
      "e2e/playwright.local-run.config.ts",
      "--list",
      `--reporter=${reporter}`,
    ],
    { cwd: path.resolve(import.meta.dir, "../.."), env: environment },
  );
};

// timeout: starts Playwright once to list the tests; it only catches a hang.
test("the suite holds exactly the tests the list expects", () => {
  const { exitCode, stdout } = listSuite("json");
  const report = v.parse(listing, JSON.parse(stdout.toString()));
  // Playwright names a file it could not load here, not on stderr.
  expect(report.errors).toEqual([]);
  expect(exitCode).toBe(0);
  // The report's tags carry no "@".
  const runs = report.suites.flatMap(specsOf).map(({ title, tags }) => ({
    title,
    tags: tags.map((tag) => `@${tag.replace(/^@/u, "")}`),
    expectedStatus: "passed",
    results: [
      {
        status: "passed",
        annotations: CHAT_LOCAL_RUN_HARNESSES.flatMap(
          (harness) => passedOnceOn(harness).annotations,
        ),
      },
    ],
  }));
  expect(unlistedTests(runs)).toEqual([]);
  expect(
    localRunVerdicts(runs).filter(
      ({ result }) => result !== FIRST_ATTEMPT.passed,
    ),
  ).toEqual([]);
}, 60_000);

// timeout: starts Playwright once to list the tests; it only catches a hang.
test("the reporter fails a run that started no test, and names each scenario", () => {
  const { exitCode, stdout } = listSuite("./e2e/local-run/reporter.ts");
  expect(exitCode).toBe(1);
  const lines = stdout.toString().split("\n");
  for (const { tag, harness } of expectedTests()) {
    expect(lines).toContain(`missing · ${tag} · ${harness}`);
  }
}, 60_000);
