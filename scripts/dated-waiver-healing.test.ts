import { panic } from "better-result";
import { expect, test } from "bun:test";
import * as fc from "fast-check";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { cacheArtifactPaths } from "oxlint-tailwindcss";
import * as v from "valibot";

import { assertProperty } from "@stll/property-testing";
import { rejectionOf } from "@stll/property-testing/rejection";

import { DAY_MS, waiverKey } from "./dated-waiver-core";
import {
  createPrivateTaskSink,
  DATED_WAIVER_AUTOFIX_LABEL,
  EXPIRY_ALERT_LABEL,
  FIX_TASK_IDENTITY_LABEL,
  fixTaskTitle,
  probeSourceFingerprint,
  RESOLUTION_POLICY,
} from "./dated-waiver-fix-task";
import type { FixEvidence } from "./dated-waiver-fix-task";
import {
  applyHealing,
  armRemoval,
  collectProbeReport,
  disarmRemoval,
  executeProbeCommand,
  type HealingActions,
  type HealingEntry,
  HealingError,
  type HealingFailure,
  HealingRunError,
  healingWriteNeeded,
  lapsedProbeSelection,
  prepareProbeInputs,
  ProbeUnansweredError,
  readReport,
  redactProbeOutput,
  renderHealingFailureSignal,
  renderRemovalEvidence,
  runHealingBoundary,
  SETTLE_FAILURE_KEY,
} from "./dated-waiver-healing";
import {
  createProbeBudget,
  PROBE_PHASE_BUDGET_MS,
  removeWaiver,
  runWaiverProbe,
} from "./dated-waiver-probes";
import {
  type githubRequest,
  listRemovalProposals,
  orphanRemovalProposals,
  type PublishedRemoval,
  retireRemoval,
  WaiverPublishError,
} from "./dated-waiver-publish";
import {
  collectWaivers,
  type DatedWaiver,
  dueWaivers,
  RECHECK_INSTRUCTIONS,
} from "./dated-waivers";

test("an isolated guard probe reads the same workspace theme snapshot and owns its CSS edits", () => {
  const temp = realpathSync(
    mkdtempSync(path.join(tmpdir(), "dated-waiver-theme-")),
  );
  const source = path.join(temp, "source");
  const checkout = path.join(temp, "checkout");
  const entry = "app.css";
  const theme = "packages/ui/theme.css";
  try {
    for (const root of [source, checkout]) {
      mkdirSync(path.join(root, "packages/ui"), { recursive: true });
      writeFileSync(path.join(root, ".git"), "gitdir: fixture");
      writeFileSync(
        path.join(root, "package.json"),
        JSON.stringify({ workspaces: ["packages/*"] }),
      );
      writeFileSync(
        path.join(root, "packages/ui/package.json"),
        JSON.stringify({
          name: "@fixture/ui",
          version: "1.0.0",
          exports: { "./theme.css": "./theme.css" },
        }),
      );
      writeFileSync(path.join(root, entry), '@import "@fixture/ui/theme.css";');
      writeFileSync(path.join(root, theme), "@theme { --color-fixture: red; }");
    }
    mkdirSync(path.join(source, "node_modules/@fixture"), { recursive: true });
    symlinkSync(
      "../../packages/ui",
      path.join(source, "node_modules/@fixture/ui"),
      "dir",
    );
    const snapshot = (directory: string) =>
      path.basename(cacheArtifactPaths(path.join(directory, entry)).json);
    const key = snapshot(source);
    mkdirSync(path.join(source, ".tailwind-cache"));
    writeFileSync(path.join(source, ".tailwind-cache", key), "fixture");
    prepareProbeInputs(source, checkout);
    expect(snapshot(checkout)).toBe(key);
    expect(
      readFileSync(
        path.join(checkout, ".tailwind-cache", snapshot(checkout)),
        "utf-8",
      ),
    ).toBe("fixture");
    writeFileSync(
      path.join(checkout, theme),
      "@theme { --color-fixture: blue; }",
    );
    expect(snapshot(checkout)).not.toBe(key);
    expect(snapshot(source)).toBe(key);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

const entry = {
  source: "bunfig.toml",
  line: 1,
  id: "example",
  kind: "release-age-exclusion",
  expiresAt: "2026-10-15T00:00:00.000Z",
  probe: { command: ["bun", "probe"], attempts: 3 },
} as const satisfies DatedWaiver;
const evidence = {
  attempts: 3,
  passed: 3,
  command: entry.probe.command,
  output: "PRIVATE FAILURE",
  runner: "Linux",
  sha: "base",
  sourceFingerprint: "failure-source",
  observedAt: "2026-10-12T00:00:00.000Z",
  run: "run-link",
};
const removal = {
  number: 42,
  headSha: "0123456789abcdef0123456789abcdef01234567",
} satisfies PublishedRemoval;
const green = {
  status: "green",
  evidence,
  files: { "bunfig.toml": "after" },
  baseFiles: { "bunfig.toml": "before" },
} as const;
const scenario = (records: HealingEntry[]) => {
  const effects: string[] = [];
  let taskState: "open" | "closed" = "open";
  let removalNumber: number | undefined = 42;
  const actions = {
    retireRemoval: async () => {},
    assessRemoval: async () => ({ status: "eligible" as const }),
    resolveFixTask: async () => {
      effects.push("resolve");
    },
    openRemoval: async () => {
      effects.push("remove");
      return removalNumber === undefined
        ? undefined
        : { ...removal, number: removalNumber };
    },
    armRemoval: async ({ number }: PublishedRemoval) => {
      effects.push(`arm:${number}`);
    },
    openFixTask: async () => {
      effects.push("fix");
      return { number: 7, state: taskState };
    },
    findTask: async () => {
      effects.push("find");
      return { number: 7, state: taskState };
    },
    alertExpiry: async () => {
      effects.push("alert");
    },
  };
  return {
    actions,
    effects,
    closeTask: () => {
      taskState = "closed";
    },
    alreadyRemoved: () => {
      removalNumber = undefined;
    },
    run: async (now: string) =>
      applyHealing({
        report: {
          failures: [],
          sha: "base",
          observedAt: "2026-10-10",
          entries: records,
        },
        actions,
        now: new Date(now),
      }),
  };
};

test("enqueue refusals fail publication instead of reporting a pending arm", async () => {
  const calls: string[][] = [];
  const armed = await armRemoval(removal, async (command) => {
    calls.push(command);
    return { exitCode: 0, stderr: "" };
  });
  expect(armed).toEqual({ signal: "dated-waiver-armed", pr: 42 });
  expect(calls).toEqual([
    [
      "gh",
      "pr",
      "merge",
      "42",
      "--repo",
      "stella/stella",
      "--auto",
      "--match-head-commit",
      removal.headSha,
    ],
  ]);
  expect(
    await rejectionOf(
      armRemoval({ ...removal, headSha: "bad" }, async () => ({
        exitCode: 0,
        stderr: "",
      })),
    ),
  ).toHaveProperty("message", "Removal head is not a full commit SHA.");
  for (const exit of [1, 2, 137]) {
    const run = scenario([{ entry, outcome: green }]);
    run.actions.armRemoval = async (published) => {
      await armRemoval(published, async () => ({ exitCode: exit, stderr: "" }));
    };
    expect(await rejectionOf(run.run("2026-10-10T00:00:00Z"))).toMatchObject({
      message: "Dated waiver operations failed; diagnostic output withheld.",
      failures: [{ key: waiverKey(entry), stage: "armRemoval" }],
    });
    expect(run.effects).toEqual(["remove", "resolve"]);
  }
});

test("disarm accepts only the exact already-disarmed response", async () => {
  const command = [
    "gh",
    "pr",
    "merge",
    "42",
    "--repo",
    "stella/stella",
    "--disable-auto",
  ];
  await disarmRemoval(42, async (actual) => {
    expect(actual).toEqual(command);
    return {
      exitCode: 1,
      stderr:
        "GraphQL: Auto merge is not enabled (disablePullRequestAutoMerge)\n",
    };
  });
  for (const result of [
    { exitCode: 1, stderr: "GraphQL: permission denied\n" },
    {
      exitCode: 1,
      stderr:
        "GraphQL: Auto merge is not enabled (disablePullRequestAutoMerge)\nAnother failure",
    },
    {
      exitCode: 137,
      stderr:
        "GraphQL: Auto merge is not enabled (disablePullRequestAutoMerge)\n",
    },
  ]) {
    expect(
      await rejectionOf(
        disarmRemoval(42, async (actual) => {
          expect(actual).toEqual(command);
          return result;
        }),
      ),
    ).toHaveProperty(
      "message",
      "Removal disarm refused or failed; diagnostic output withheld.",
    );
  }
});

test("recorded failures publish before an earlier removal's enqueue can refuse", async () => {
  const run = scenario([
    { entry, outcome: green },
    {
      entry: { ...entry, id: "later" },
      outcome: {
        ...green,
        status: "red",
        evidence: { ...evidence, passed: 2 },
      },
    },
  ]);
  run.actions.armRemoval = async (published) => {
    await armRemoval(published, async () => ({ exitCode: 1, stderr: "" }));
  };
  expect(await rejectionOf(run.run("2026-10-10T00:00:00Z"))).toMatchObject({
    message: "Dated waiver operations failed; diagnostic output withheld.",
    failures: [{ key: waiverKey(entry), stage: "armRemoval" }],
  });
  expect(run.effects).toEqual(["fix", "remove", "resolve"]);
});

test("N/N green removes through the sanctioned arm collaborator; main no-op never arms", async () => {
  const fresh = scenario([{ entry, outcome: green }]);
  await fresh.run("2026-10-10T00:00:00Z");
  expect(fresh.effects).toEqual(["remove", "resolve", "arm:42"]);
  const merged = scenario([{ entry, outcome: green }]);
  merged.alreadyRemoved();
  await merged.run("2026-10-10T00:00:00Z");
  expect(merged.effects).toEqual(["remove", "resolve"]);
});

test("partial and zero-sample greens cannot publish", async () => {
  for (const passed of [0, 1, 2]) {
    const run = scenario([
      { entry, outcome: { ...green, evidence: { ...evidence, passed } } },
    ]);
    expect(await rejectionOf(run.run("2026-10-10T00:00:00Z"))).toMatchObject({
      message: "Dated waiver operations failed; diagnostic output withheld.",
      failures: [{ key: waiverKey(entry), stage: "evidence" }],
    });
    expect(run.effects).toEqual([]);
  }
});

test("red opens one root-cause task and only signals expiry at T-1", async () => {
  const records: HealingEntry[] = [
    {
      entry,
      outcome: {
        ...green,
        status: "red",
        evidence: { ...evidence, passed: 2 },
      },
    },
  ];
  const before = scenario(records);
  await before.run("2026-10-13T23:59:59Z");
  expect(before.effects).toEqual(["fix"]);
  const due = scenario(records);
  await due.run("2026-10-14T00:00:00Z");
  expect(due.effects).toEqual(["fix", "alert"]);
});

test("samples cut off by the shared budget answer nothing and keep within the phase", async () => {
  let clock = 0;
  const timeoutEntry = {
    ...entry,
    probe: { command: entry.probe.command, attempts: 20 },
  };
  const budget = createProbeBudget({ attempts: 20, now: () => clock });
  const result = await runWaiverProbe(timeoutEntry, {
    run: async (command) =>
      budget.run(command, async ({ timeoutMs }) => {
        clock += timeoutMs;
        return { passed: false, output: "Probe attempt timed out." };
      }),
  });
  expect(result.status).toBe("unanswered");
  expect(result.attempts).toBe(20);
  expect(result.passed).toBe(0);
  expect(clock).toBeLessThanOrEqual(PROBE_PHASE_BUDGET_MS);
});

test("twenty failed samples publish one private fix task", async () => {
  const failing = {
    ...entry,
    probe: { command: entry.probe.command, attempts: 20 },
  };
  const result = await runWaiverProbe(failing, {
    run: async () => ({ passed: false, output: "Probe attempt failed." }),
  });
  if (result.status !== "red") {
    throw new TypeError("Expected failed evidence");
  }
  const fixture = taskFixture();
  const sink = await createPrivateTaskSink({
    repo: "stella/companion",
    request: fixture.request,
    ensureLabel: fixture.ensureLabel,
  });
  const lifecycle = scenario([]);
  await applyHealing({
    now: new Date("2026-10-10T00:00:00Z"),
    report: {
      failures: [],
      sha: evidence.sha,
      observedAt: "2026-10-10",
      entries: [
        {
          entry: failing,
          outcome: {
            ...green,
            status: "red",
            evidence: { ...evidence, ...result },
          },
        },
      ],
    },
    actions: { ...lifecycle.actions, ...sink },
  });
  expect(fixture.tasks).toHaveLength(1);
  expect(fixture.tasks.at(0)?.body).toContain("Probe attempt failed.");
  expect(fixture.tasks.at(0)?.body).toContain('"attempts": 20');
  expect(lifecycle.effects).toEqual([]);
  expect(failing.expiresAt).toBe(entry.expiresAt);
});

test("twenty hanging Bun commands become recorded unanswered timeouts", async () => {
  const hanging = {
    ...entry,
    probe: {
      attempts: 20,
      command: [process.execPath, "-e", "setInterval(() => {}, 1000)"],
    },
  };
  let launched = 0;
  const result = await runWaiverProbe(hanging, {
    run: async (command) => {
      launched += 1;
      return executeProbeCommand({
        command,
        timeoutMs: 10,
        cwd: import.meta.dir,
        env: {},
        secrets: [],
      });
    },
  });
  expect(launched).toBe(20);
  expect(result.status).toBe("unanswered");
  expect(result.attempts).toBe(20);
  expect(result.passed).toBe(0);
  expect(result.output.match(/Probe attempt timed out\./gu)).toHaveLength(20);
});

// A launcher whose work runs in a child, as `bun <package-bin>` runs a
// linter. The child keeps a FIFO open for writing, and `cat` on its read end
// exits only once every writer has exited.
const withDescendant = async (
  launcher: string,
  probe: (command: string[], cwd: string) => Promise<void>,
) => {
  const directory = mkdtempSync(path.join(tmpdir(), "dated-waiver-group-"));
  const fifo = path.join(directory, "descendant");
  expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
  const descendantGone = Bun.spawn(["cat", fifo], { stdout: "ignore" });
  try {
    await probe(
      ["sh", "-c", `exec 3>"$0"; sleep 600 & ${launcher}`, fifo],
      directory,
    );
    expect(await descendantGone.exited).toBe(0);
  } finally {
    descendantGone.kill();
    rmSync(directory, { recursive: true, force: true });
  }
};

test("a timed-out probe ends every process it started, not only its launcher", async () => {
  await withDescendant("wait", async (command, cwd) => {
    const result = await executeProbeCommand({
      command,
      timeoutMs: 1000,
      cwd,
      env: { PATH: process.env["PATH"] },
      secrets: [],
    });
    expect(result.passed).toBe(false);
    expect(result.output).toContain("Probe attempt timed out.");
  });
});

test("a finished probe leaves no descendant holding its output open", async () => {
  await withDescendant("exit 0", async (command, cwd) => {
    const result = await executeProbeCommand({
      command,
      timeoutMs: PROBE_PHASE_BUDGET_MS,
      cwd,
      env: { PATH: process.env["PATH"] },
      secrets: [],
    });
    expect(result).toEqual({ passed: true, output: "\n" });
  });
});

// Runs the signal fixture and stops it while its "stopped" probe is active.
// With `escape`, that probe first leaves a descendant outside its process
// group holding the probe's output open; the helper ends it afterwards. The
// fixture's probe timeout outlasts any test timeout, so a run that waits for
// that descendant's output instead of ending on the signal fails the test.
const stopHealingDuringProbe = async ({ escape }: { escape: boolean }) => {
  const directory = mkdtempSync(path.join(tmpdir(), "dated-waiver-signal-"));
  const log = path.join(directory, "probes");
  const ready = path.join(directory, "ready");
  const escapedPid = path.join(directory, "escaped-pid");
  expect(Bun.spawnSync(["mkfifo", ready]).exitCode).toBe(0);
  // `cat` exits once the active probe has written to the FIFO.
  const running = Bun.spawn(["cat", ready], { stdout: "pipe" });
  const run = Bun.spawn(
    [
      process.execPath,
      path.join(import.meta.dir, "dated-waiver-healing-signal.fixture.ts"),
      log,
      ready,
      ...(escape ? [escapedPid] : []),
    ],
    { stdout: "ignore", stderr: "pipe" },
  );
  try {
    expect(await new Response(running.stdout).text()).toBe("running\n");
    run.kill("SIGTERM");
    expect(await run.exited).toBe(128 + 15);
    expect(await new Response(run.stderr).text()).toContain(
      "Dated waiver healing stopped on a signal; no report was written.",
    );
    // The failed probe before the signal was recorded and probed past; the
    // waiver after it never ran.
    expect(readFileSync(log, "utf-8")).toBe("failing\nstopped\n");
  } finally {
    run.kill("SIGKILL");
    running.kill();
    const escaped = Bun.file(escapedPid);
    if (await escaped.exists()) {
      process.kill(Number(await escaped.text()), "SIGKILL");
    }
    rmSync(directory, { recursive: true, force: true });
  }
};

test("a stop signal during a probe ends the healing run once the probe settles, while a plain failure does not", async () => {
  await stopHealingDuringProbe({ escape: false });
});

test("a stop signal ends the healing run when its probe exits, even if an escaped descendant holds the probe's output", async () => {
  await stopHealingDuringProbe({ escape: true });
});

test("after a normal exit, output an escaped descendant writes later is still collected", async () => {
  const result = await executeProbeCommand({
    command: [
      process.execPath,
      "-e",
      'Bun.spawn(["sh", "-c", "sleep 0.5; echo late"], { detached: true, stdout: "inherit", stderr: "inherit" }).unref();',
    ],
    timeoutMs: PROBE_PHASE_BUDGET_MS,
    cwd: import.meta.dir,
    env: { PATH: process.env["PATH"] },
    secrets: [],
  });
  expect(result).toEqual({ passed: true, output: "late\n\n" });
});

test("an unprobed lapsed entry only alerts its existing task", async () => {
  const expired = scenario([{ entry, outcome: { status: "expired" } }]);
  await expired.run("2026-10-15T00:00:00Z");
  expect(expired.effects).toEqual(["find", "alert"]);
  const fixed = scenario([{ entry, outcome: { status: "expired" } }]);
  fixed.closeTask();
  await fixed.run("2026-10-16T00:00:00Z");
  expect(fixed.effects).toEqual(["find"]);
});

test("a probed lapsed entry heals by removal or a fix task", async () => {
  // A lapse no longer ends healing: green evidence still removes the waiver.
  const lapsedGreen = scenario([{ entry, outcome: green }]);
  await lapsedGreen.run("2026-10-15T00:00:00Z");
  expect(lapsedGreen.effects).toEqual(["remove", "resolve", "arm:42"]);
  const lapsedRed = scenario([
    {
      entry,
      outcome: {
        ...green,
        status: "red",
        evidence: { ...evidence, passed: 2 },
      },
    },
  ]);
  await lapsedRed.run("2026-10-15T00:00:00Z");
  expect(lapsedRed.effects).toEqual(["fix", "alert"]);
  // Partial green evidence cannot remove a lapsed waiver either.
  const partialGreen = scenario([
    { entry, outcome: { ...green, evidence: { ...evidence, passed: 2 } } },
  ]);
  expect(
    await rejectionOf(partialGreen.run("2026-10-15T00:00:00Z")),
  ).toMatchObject({ _tag: "HealingRunError" });
  expect(partialGreen.effects).not.toContain("remove");
  expect(entry.expiresAt).toBe("2026-10-15T00:00:00.000Z");
});

test("lapsed entries are probed in a daily rotation that covers them all", () => {
  const lapsedEntries = Array.from({ length: 60 }, (_, index) => ({
    ...entry,
    id: `lapsed-${index}`,
  }));
  const current = { ...entry, id: "current", expiresAt: "2027-06-01" };
  const due = [...lapsedEntries, current];
  const keys = new Set(lapsedEntries.map((item) => waiverKey(item)));
  const day = (offset: number) =>
    new Date(Date.parse("2026-10-20T05:00:00Z") + offset * DAY_MS);
  // Within twice lapsed / perRun days every lapsed entry comes up once.
  const seen = new Set<string>();
  for (let offset = 0; offset < 2 * (60 / 6); offset += 1) {
    const selected = lapsedProbeSelection(due, day(offset), 6);
    expect(selected.size).toBe(6);
    for (const key of selected) {
      expect(keys.has(key)).toBe(true);
      seen.add(key);
    }
  }
  expect(seen).toEqual(keys);
  // One more lapsed entry leaves the rest of the day's selection in place.
  const extra = { ...entry, id: "lapsed-extra" };
  const before = lapsedProbeSelection(due, day(4), 6);
  const after = lapsedProbeSelection([...due, extra], day(4), 6);
  expect(
    [...before].filter((key) => after.has(key)).length,
  ).toBeGreaterThanOrEqual(5);
  expect(lapsedProbeSelection(due, day(0), 100)).toEqual(keys);
  expect(lapsedProbeSelection([current], day(0), 6).size).toBe(0);
  // Documentation entries are probed every run and take no place in it.
  const documentation = lapsedEntries.map((item) => ({
    ...item,
    kind: "no-llms-txt" as const,
  }));
  expect(lapsedProbeSelection(documentation, day(0), 6).size).toBe(0);
});

const noReopen = () => panic("No probe was cut off");

test("every lapsed documentation entry is probed, so a shared date can renew", async () => {
  const owners = Array.from({ length: 20 }, (_, index) => ({
    ...entry,
    id: `doc-${index}`,
    kind: "no-llms-txt" as const,
  }));
  const probed: string[] = [];
  const report = await collectProbeReport({
    reopenBudget: noReopen,
    due: [...owners, entry],
    sha: "base",
    now: new Date("2026-11-30"),
    probe: async (owner) => {
      probed.push(owner.id);
      return green;
    },
  });
  expect(probed).toEqual(owners.map(({ id }) => id));
  expect(report.entries.at(-1)?.outcome.status).toBe("expired");
});

test("an unprobed lapsed entry keeps a removal opened from earlier evidence", async () => {
  let retired = false;
  const expired = scenario([{ entry, outcome: { status: "expired" } }]);
  expired.actions.retireRemoval = async () => {
    retired = true;
  };
  await expired.run("2026-10-15T00:00:00Z");
  expect(retired).toBe(false);
});

test("premature expired evidence cannot alert before the owner deadline", async () => {
  const expired = scenario([{ entry, outcome: { status: "expired" } }]);
  expect(await rejectionOf(expired.run("2026-10-10T00:00:00Z"))).toMatchObject({
    message: "Dated waiver operations failed; diagnostic output withheld.",
    failures: [{ key: waiverKey(entry), stage: "evidence" }],
  });
  expect(expired.effects).toEqual([]);
});

test("public evidence contains counts and provenance, never captured failures", () => {
  const body = renderRemovalEvidence(evidence);
  expect(body).not.toContain(evidence.output);
  for (const value of ["3/3", "bun", "Linux", "base", "run-link"]) {
    expect(body).toContain(value);
  }
  expect(
    redactProbeOutput("Bearer abc ghp_123secret credential123", [
      "credential123",
    ]),
  ).toBe("Bearer [REDACTED] [REDACTED] [REDACTED]");
  expect(redactProbeOutput("x".repeat(100_000), [])).toHaveLength(24_000);
});

const issueInput = v.looseObject({
  title: v.string(),
  body: v.string(),
  labels: v.array(v.string()),
});
type TaskFixtureOptions = { privateRepo?: boolean; missingLabels?: boolean };
const taskFixture = ({
  privateRepo = true,
  missingLabels = false,
}: TaskFixtureOptions = {}) => {
  const labels = missingLabels
    ? []
    : [DATED_WAIVER_AUTOFIX_LABEL, EXPIRY_ALERT_LABEL, FIX_TASK_IDENTITY_LABEL];
  const tasks: {
    number: number;
    body: string;
    state: "open" | "closed";
    labels: { name: string }[];
  }[] = [];
  const writes: unknown[] = [];
  let mergedResolution: "none" | "merged" | "unmerged" | "not-included" =
    "none";
  const ensuredLabels: string[] = [];
  const ensureLabel = async (repo: string, label: string): Promise<void> => {
    expect(repo).toBe("stella/companion");
    ensuredLabels.push(label);
    if (!labels.includes(label)) {
      labels.push(label);
      writes.push({ label });
    }
  };
  const request = async (
    args: readonly string[],
    input?: unknown,
  ): Promise<unknown> => {
    const endpoint = args.at(0);
    if (endpoint === "repos/stella/companion") {
      return { private: privateRepo };
    }
    if (endpoint === "repos/stella/companion/issues" && input === undefined) {
      return tasks;
    }
    if (endpoint === "repos/stella/companion/issues/1" && input === undefined) {
      return tasks.at(0);
    }
    if (endpoint === "repos/stella/companion/issues/1/timeline") {
      return mergedResolution !== "none"
        ? [
            {
              event: "cross-referenced",
              source: {
                issue: {
                  number: 55,
                  repository_url: "https://api.github.com/repos/stella/stella",
                  pull_request: {
                    url: "https://api.github.com/repos/stella/stella/pulls/55",
                  },
                },
              },
            },
          ]
        : [];
    }
    if (endpoint === "repos/stella/stella/pulls/55") {
      return {
        merged_at:
          mergedResolution === "unmerged" ? null : "2026-10-11T00:00:00Z",
        merge_commit_sha: "root-cause-fix",
      };
    }
    if (endpoint === "repos/stella/stella/compare/base...root-cause-fix") {
      return { status: "ahead" };
    }
    if (
      endpoint === "repos/stella/stella/compare/root-cause-fix...resolved-head"
    ) {
      return {
        status: mergedResolution === "not-included" ? "diverged" : "ahead",
      };
    }
    writes.push(input);
    if (v.is(v.object({ state: v.literal("closed") }), input)) {
      const task = tasks.at(0);
      if (!task) {
        throw new TypeError("Task fixture missing");
      }
      task.state = "closed";
      return task;
    }
    if (endpoint === "repos/stella/companion/issues/1/labels") {
      const addedLabels = v.parse(
        v.object({ labels: v.array(v.string()) }),
        input,
      ).labels;
      const task = tasks.at(0);
      if (!task) {
        throw new TypeError("Task fixture missing");
      }
      task.labels.push(...addedLabels.map((name) => ({ name })));
      return task.labels;
    }
    const parsed = v.parse(issueInput, input);
    const task = {
      number: 1,
      body: parsed.body,
      state: "open" as const,
      labels: parsed.labels.map((name) => ({ name })),
    };
    if (tasks.length === 0) {
      tasks.push(task);
    } else {
      tasks.splice(0, tasks.length, task);
    }
    return task;
  };
  return {
    tasks,
    writes,
    request,
    labels,
    ensureLabel,
    ensuredLabels,
    linkMergedResolution: (
      mode: "merged" | "unmerged" | "not-included" = "merged",
    ) => {
      mergedResolution = mode;
    },
  };
};

test("failing evidence is refused before any public issue write", async () => {
  const fake = taskFixture({ privateRepo: false });
  expect(
    await rejectionOf(
      createPrivateTaskSink({
        repo: "stella/companion",
        request: fake.request,
        ensureLabel: fake.ensureLabel,
      }),
    ),
  ).toMatchObject({
    message: expect.stringContaining("Fix tasks require a private repository"),
  });
  expect(fake.writes).toEqual([]);
  expect(fake.ensuredLabels).toEqual([]);
  expect(
    await rejectionOf(
      createPrivateTaskSink({
        repo: "stella/stella",
        request: fake.request,
        ensureLabel: fake.ensureLabel,
      }),
    ),
  ).toMatchObject({
    message: expect.stringContaining(
      "Fix tasks require a separate private companion repository",
    ),
  });
});

test("red replay refreshes exactly one private task, reopens it, and alerts once", async () => {
  const fake = taskFixture();
  const sink = await createPrivateTaskSink({
    repo: "stella/companion",
    request: fake.request,
    ensureLabel: fake.ensureLabel,
  });
  const first = await sink.openFixTask(entry, evidence);
  expect(fake.tasks).toHaveLength(1);
  expect(first.body).toContain("PRIVATE FAILURE");
  expect(first.body).toContain("Fix the root cause");
  expect(first.labels).toEqual([
    { name: FIX_TASK_IDENTITY_LABEL },
    { name: DATED_WAIVER_AUTOFIX_LABEL },
  ]);
  const task = fake.tasks.at(0);
  if (!task) {
    throw new TypeError("Task fixture missing");
  }
  task.state = "closed";
  const next = await sink.openFixTask(entry, evidence);
  expect(next.number).toBe(first.number);
  expect(next.state).toBe("open");
  expect(fake.tasks).toHaveLength(1);
  await sink.alertExpiry(next);
  const writes = fake.writes.length;
  await sink.alertExpiry(next);
  expect(fake.writes).toHaveLength(writes);
  expect(fake.tasks.at(0)?.labels).toContainEqual({ name: EXPIRY_ALERT_LABEL });
  expect(waiverKey({ ...entry, expiresAt: "2026-12-01" })).toBe(
    waiverKey(entry),
  );
});

/** A companion repository holding any number of tasks. */
const taskList = (bodies: readonly string[]) => {
  const tasks = bodies.map((body, index) => ({
    number: index + 1,
    body,
    state: "open",
    labels: [{ name: FIX_TASK_IDENTITY_LABEL }],
  }));
  const request: typeof githubRequest = async (args, body) => {
    const target = args.at(0) ?? "";
    if (target === "repos/stella/companion") {
      return { private: true };
    }
    const number = /\/issues\/(\d+)$/u.exec(target)?.at(1);
    if (number !== undefined) {
      const task = tasks.find((one) => one.number === Number(number));
      const { state } = v.parse(v.object({ state: v.string() }), body);
      return task === undefined ? {} : Object.assign(task, { state });
    }
    const page = Number(
      args.find((arg) => arg.startsWith("page="))?.slice("page=".length),
    );
    const open = args.includes("state=open");
    return tasks
      .filter(({ state }) => !open || state === "open")
      .slice((page - 1) * 100, page * 100);
  };
  return { tasks, request };
};

test("a task closes once its waiver is gone or renewed, whatever page lists it", async () => {
  const owners = Array.from({ length: 130 }, (_, index) => ({
    ...entry,
    id: `task-${index}`,
  }));
  const marker = (owner: DatedWaiver) =>
    `<!-- dated-waiver:${waiverKey(owner)} -->`;
  const fake = taskList([
    ...owners.map((owner) => `${marker(owner)}\nbody`),
    // Only the first line identifies a task; its captured output does not.
    `Handwritten.\n${marker(owners[0] ?? entry)}\n`,
  ]);
  const sink = await createPrivateTaskSink({
    repo: "stella/companion",
    request: fake.request,
    ensureLabel: async () => {},
  });
  const due = owners.filter((_, index) => index % 3 === 0);
  await sink.closeSettledTasks(due);
  expect(
    fake.tasks
      .filter(({ state }) => state === "open")
      .map(({ number }) => number),
  ).toEqual([
    ...owners.flatMap((_, index) => (index % 3 === 0 ? [index + 1] : [])),
    owners.length + 1,
  ]);
});

test("a settled-task failure fails the run beside its other work", async () => {
  const { actions, effects } = scenario([]);
  const error = await rejectionOf(
    applyHealing({
      now: new Date("2026-10-10T00:00:00Z"),
      actions,
      report: {
        failures: [],
        sha: "base",
        observedAt: "2026-10-10",
        entries: [{ entry, outcome: green }],
      },
      settleTasks: async () => {
        throw new HealingError({ message: "Listing unavailable" });
      },
    }),
  );
  expect(effects).toEqual(["remove", "resolve", "arm:42"]);
  expect(error).toMatchObject({
    failures: [{ key: SETTLE_FAILURE_KEY, stage: "settleTasks" }],
  });
});

test("task titles name their entry in one bounded line", () => {
  expect(fixTaskTitle(entry)).toBe(
    `Maintenance · example [${waiverKey(entry).slice(0, 8)}]`,
  );
  const long = fixTaskTitle({ ...entry, id: "a\nb ".repeat(200) });
  expect(long).not.toContain("\n");
  expect(long.length).toBeLessThan(256);
});

test("closed task at T-1 never emits the expiry signal", async () => {
  const fake = taskFixture();
  const sink = await createPrivateTaskSink({
    repo: "stella/companion",
    request: fake.request,
    ensureLabel: fake.ensureLabel,
  });
  const task = await sink.openFixTask(entry, evidence);
  const current = fake.tasks.at(0);
  if (!current) {
    throw new TypeError("Task fixture missing");
  }
  current.state = "closed";
  const before = fake.writes.length;
  await sink.alertExpiry(task);
  expect(fake.writes).toHaveLength(before);
});

test("successful removal evidence resolves a prior fix task so expiry cannot emit a stale alert", async () => {
  const fake = taskFixture();
  const sink = await createPrivateTaskSink({
    repo: "stella/companion",
    request: fake.request,
    ensureLabel: fake.ensureLabel,
  });
  const task = await sink.openFixTask(repositoryEntry, evidence);
  await sink.resolveFixTask(repositoryEntry, {
    ...evidence,
    sha: "resolved-head",
    sourceFingerprint: "fixed-source",
  });
  expect(fake.tasks.at(0)?.state).toBe("closed");
  const writes = fake.writes.length;
  await sink.resolveFixTask(repositoryEntry, {
    ...evidence,
    sha: "resolved-head",
    sourceFingerprint: "fixed-source",
  });
  await sink.alertExpiry(task);
  expect(fake.writes).toHaveLength(writes);
});

test("all consumer, identity and alert labels exist before a task is created", async () => {
  const fake = taskFixture({ missingLabels: true });
  const sink = await createPrivateTaskSink({
    repo: "stella/companion",
    request: fake.request,
    ensureLabel: fake.ensureLabel,
  });
  expect(fake.labels.toSorted()).toEqual(
    [
      DATED_WAIVER_AUTOFIX_LABEL,
      EXPIRY_ALERT_LABEL,
      FIX_TASK_IDENTITY_LABEL,
    ].toSorted(),
  );
  expect(fake.tasks).toEqual([]);
  expect(fake.ensuredLabels).toEqual([
    DATED_WAIVER_AUTOFIX_LABEL,
    EXPIRY_ALERT_LABEL,
    FIX_TASK_IDENTITY_LABEL,
  ]);
  const writes = fake.writes.length;
  await createPrivateTaskSink({
    repo: "stella/companion",
    request: fake.request,
    ensureLabel: fake.ensureLabel,
  });
  expect(fake.writes).toHaveLength(writes);
  expect(fake.ensuredLabels).toHaveLength(6);
  const task = await sink.openFixTask(entry, evidence);
  expect(task.labels).toContainEqual({ name: FIX_TASK_IDENTITY_LABEL });
  expect(task.labels).toContainEqual({ name: DATED_WAIVER_AUTOFIX_LABEL });
});

test("label provisioning failure blocks task publication", async () => {
  const fake = taskFixture();
  expect(
    await rejectionOf(
      createPrivateTaskSink({
        repo: "stella/companion",
        request: fake.request,
        ensureLabel: async () => {
          throw new TypeError("Label provisioning unavailable");
        },
      }),
    ),
  ).toMatchObject({
    message: expect.stringContaining("Label provisioning unavailable"),
  });
  expect(fake.tasks).toEqual([]);
  expect(fake.writes).toEqual([]);
});

test("task identity comes from its published header", async () => {
  const fake = taskFixture();
  const sink = await createPrivateTaskSink({
    repo: "stella/companion",
    request: fake.request,
    ensureLabel: fake.ensureLabel,
  });
  const own = await sink.openFixTask(entry, evidence);
  expect(own.body.split("\n").at(0)).toBe(
    `<!-- dated-waiver:${waiverKey(entry)} -->`,
  );
  expect(await sink.findTask({ ...entry, id: "other" })).toBeUndefined();
  expect((await sink.findTask(entry))?.number).toBe(own.number);
});

const repositoryEntry = { ...entry, kind: "quarantined-test" } as const;

const resolutionScenario = async (
  kind: DatedWaiver["kind"] = "quarantined-test",
) => {
  const owner = { ...repositoryEntry, kind };
  const fake = taskFixture();
  const sink = await createPrivateTaskSink({
    repo: "stella/companion",
    request: fake.request,
    ensureLabel: fake.ensureLabel,
  });
  const effects: string[] = [];
  let now = "2026-10-12T00:00:00Z";
  const actions = {
    retireRemoval: async () => {},
    ...sink,
    openRemoval: async () => {
      effects.push("remove");
      return removal;
    },
    resolveFixTask: async (taskOwner: DatedWaiver, proof: FixEvidence) => {
      await sink.resolveFixTask(taskOwner, proof);
      effects.push("resolve");
    },
    armRemoval: async () => {
      effects.push("arm");
    },
  };
  const run = async (status: "red" | "green", proof: FixEvidence) =>
    applyHealing({
      now: new Date(now),
      actions,
      report: {
        failures: [],
        sha: proof.sha,
        observedAt: "2026-10-12",
        entries: [
          { entry: owner, outcome: { ...green, status, evidence: proof } },
        ],
      },
    });
  await run("red", { ...evidence, passed: 2 });
  return {
    fake,
    effects,
    run,
    sink,
    advanceToWarning: () => {
      now = "2026-10-14T00:00:00Z";
    },
  };
};

test("green on the failed commit cannot remove the waiver or close its task", async () => {
  const healing = await resolutionScenario();
  const writes = healing.fake.writes.length;
  await healing.run("green", evidence);
  expect(healing.effects).toEqual([]);
  expect(healing.fake.writes).toHaveLength(writes);
  expect(healing.fake.tasks.at(0)?.state).toBe("open");
});

test("a changed commit and changed probe source permits removal and task closure", async () => {
  const healing = await resolutionScenario();
  await healing.run("green", {
    ...evidence,
    sha: "resolved-head",
    sourceFingerprint: "fixed-source",
  });
  expect(healing.effects).toEqual(["remove", "resolve", "arm"]);
  expect(healing.fake.tasks.at(0)?.state).toBe("closed");
});

test("an unrelated commit with unchanged probe source remains blocked", async () => {
  const healing = await resolutionScenario();
  await healing.run("green", { ...evidence, sha: "unrelated-head" });
  expect(healing.effects).toEqual([]);
  expect(healing.fake.tasks.at(0)?.state).toBe("open");
});

test("a closed task's merged resolution included in the probe commit permits removal", async () => {
  const healing = await resolutionScenario();
  const task = healing.fake.tasks.at(0);
  if (!task) {
    throw new TypeError("Task fixture missing");
  }
  task.state = "closed";
  healing.fake.linkMergedResolution();
  await healing.run("green", { ...evidence, sha: "resolved-head" });
  expect(healing.effects).toEqual(["remove", "resolve", "arm"]);
  expect(task.state).toBe("closed");
});

test("missing failure source metadata blocks automatic resolution", async () => {
  const healing = await resolutionScenario();
  const task = healing.fake.tasks.at(0);
  if (!task) {
    throw new TypeError("Task fixture missing");
  }
  task.body = task.body
    .split("\n")
    .filter((line) => !line.startsWith("<!-- failure-source:"))
    .join("\n");
  await healing.run("green", {
    ...evidence,
    sha: "resolved-head",
    sourceFingerprint: "fixed-source",
  });
  expect(healing.effects).toEqual([]);
  expect(task.state).toBe("open");
});

test("source fingerprints ignore input order and change with probe contents", () => {
  const baseline = {
    "bun.lock": "dependencies",
    "bunfig.toml": "without waiver",
  };
  expect(
    probeSourceFingerprint({
      "bunfig.toml": "without waiver",
      "bun.lock": "dependencies",
    }),
  ).toBe(probeSourceFingerprint(baseline));
  for (const file of Object.keys(baseline)) {
    expect(
      probeSourceFingerprint({ ...baseline, [file]: "changed probe input" }),
    ).not.toBe(probeSourceFingerprint(baseline));
  }
});

test("the failed commit remains blocked even if fingerprint metadata differs", async () => {
  const healing = await resolutionScenario();
  await healing.run("green", {
    ...evidence,
    sourceFingerprint: "fixed-source",
  });
  expect(healing.effects).toEqual([]);
  expect(healing.fake.tasks.at(0)?.state).toBe("open");
});

test("blocked green evidence signals an unresolved task at T-1", async () => {
  const healing = await resolutionScenario();
  healing.advanceToWarning();
  await healing.run("green", evidence);
  expect(healing.effects).toEqual([]);
  expect(healing.fake.tasks.at(0)?.state).toBe("open");
  expect(healing.fake.tasks.at(0)?.labels).toContainEqual({
    name: EXPIRY_ALERT_LABEL,
  });
});

test("closed tasks require a merged resolution included in the probe commit", async () => {
  for (const mode of ["no-link", "unmerged", "not-included"] as const) {
    const healing = await resolutionScenario();
    const task = healing.fake.tasks.at(0);
    if (!task) {
      throw new TypeError("Task fixture missing");
    }
    task.state = "closed";
    if (mode !== "no-link") {
      healing.fake.linkMergedResolution(mode);
    }
    await healing.run("green", { ...evidence, sha: "resolved-head" });
    expect(healing.effects).toEqual([]);
    expect(task.state).toBe("closed");
  }
});

const recoveryCases = {
  "no-llms-txt": "later-green",
  "release-age-exclusion": "later-green",
  "release-age-exception": "later-green",
  "dependency-audit": "later-green",
  "suppression-waiver": "changed-source",
  "quarantined-test": "changed-source",
  "guard-rollout": "changed-source",
  "flaky-test-quarantine": "changed-source",
  "pending-contract-migration": "changed-source",
  "journey-exception": "changed-source",
} as const satisfies Record<
  DatedWaiver["kind"],
  "later-green" | "changed-source"
>;

test("every inventory kind has an exercised resolution policy", () => {
  expect(Object.keys(RESOLUTION_POLICY).toSorted()).toEqual(
    Object.keys(RECHECK_INSTRUCTIONS).toSorted(),
  );
  expect(Object.keys(recoveryCases).toSorted()).toEqual(
    Object.keys(RECHECK_INSTRUCTIONS).toSorted(),
  );
});

test("automated healing never removes an unshipped pending contract entry", () => {
  const pending = {
    ...entry,
    source: "apps/api/src/lib/db/pending-contract-migrations/registry.ts",
    id: "20261015060000_contract",
    kind: "pending-contract-migration",
    probe: {
      command: ["test", "-d", "apps/api/drizzle/20261015060000_contract"],
      attempts: 20,
    },
  } as const satisfies DatedWaiver;
  expect(() => removeWaiver(pending, () => "registry contents")).toThrow(
    "Automatic removal is disabled for pending-contract-migration",
  );
});

for (const [kind, recovery] of Object.entries(recoveryCases)) {
  test(`${kind} requires its declared recovery evidence`, async () => {
    const isProbeKind = (candidate: string): candidate is DatedWaiver["kind"] =>
      candidate in RECHECK_INSTRUCTIONS;
    if (!isProbeKind(kind)) {
      throw new TypeError("Unknown probe fixture");
    }
    const owner = { ...entry, kind };
    const fake = taskFixture();
    const sink = await createPrivateTaskSink({
      repo: "stella/companion",
      request: fake.request,
      ensureLabel: fake.ensureLabel,
    });
    await sink.openFixTask(owner, { ...evidence, passed: 2 });
    const later = { ...evidence, observedAt: "2026-10-13T00:00:00.000Z" };
    for (const observedAt of [
      evidence.observedAt,
      "2026-10-11T00:00:00.000Z",
      "invalid",
    ]) {
      expect(
        (await sink.assessRemoval(owner, { ...evidence, observedAt })).status,
      ).toBe("blocked");
    }
    expect((await sink.assessRemoval(owner, later)).status).toBe(
      recovery === "later-green" ? "eligible" : "blocked",
    );
    expect(
      (await sink.assessRemoval(owner, { ...later, passed: 2 })).status,
    ).toBe("blocked");
    expect(
      (await sink.assessRemoval(owner, { ...later, attempts: 2 })).status,
    ).toBe("blocked");
    const resolved = {
      ...later,
      sha: "resolved-head",
      sourceFingerprint: "fixed-source",
    };
    expect((await sink.assessRemoval(owner, resolved)).status).toBe("eligible");
    await sink.resolveFixTask(
      owner,
      recovery === "later-green" ? later : resolved,
    );
    expect(fake.tasks.at(0)?.state).toBe("closed");
  });
}

test("later full-green external recovery removes and closes the same-source task", async () => {
  const healing = await resolutionScenario("no-llms-txt");
  await healing.run("green", {
    ...evidence,
    observedAt: "2026-10-13T00:00:00.000Z",
  });
  expect(healing.effects).toEqual(["remove", "resolve", "arm"]);
  expect(healing.fake.tasks.at(0)?.state).toBe("closed");
});

const lifecycleOwner = {
  ...entry,
  kind: "no-llms-txt",
} as const satisfies DatedWaiver;
const proposalLifecycle = async (owner: DatedWaiver = lifecycleOwner) => {
  const fake = taskFixture();
  const sink = await createPrivateTaskSink({
    repo: "stella/companion",
    request: fake.request,
    ensureLabel: fake.ensureLabel,
  });
  let proposal:
    | { number: number; status: "armed" | "unarmed" | "closed"; body: string }
    | undefined;
  let created = 0;
  let disarmExit = 0;
  let publications = 0;
  const effects: string[] = [];
  const request = async (
    args: readonly string[],
    input?: unknown,
  ): Promise<unknown> => {
    const endpoint = args.at(0);
    if (endpoint === "repos/stella/stella/pulls" && input === undefined) {
      if (args.some((arg) => arg.startsWith("head="))) {
        expect(args).toContain(
          `head=stella:chore/dated-waiver-${waiverKey(owner)}`,
        );
      }
      if (!proposal) {
        return [];
      }
      switch (proposal.status) {
        case "closed":
          return [];
        case "armed":
        case "unarmed":
          return [
            {
              ...proposal,
              title: "chore: remove verified dated waiver",
              base: { ref: "main" },
              head: {
                ref: `chore/dated-waiver-${waiverKey(owner)}`,
                repo: { full_name: "stella/stella" },
              },
            },
          ];
        default:
          proposal.status satisfies never;
          throw new TypeError("Unhandled proposal status");
      }
    }
    if (
      proposal !== undefined &&
      input !== undefined &&
      endpoint === `repos/stella/stella/pulls/${String(proposal.number)}`
    ) {
      const close = v.parse(
        v.object({ state: v.literal("closed"), body: v.string() }),
        input,
      );
      expect(proposal.status).toBe("unarmed");
      proposal.status = "closed";
      proposal.body = close.body;
      effects.push("close");
      return proposal;
    }
    throw new TypeError(
      `Unexpected proposal fixture endpoint: ${endpoint ?? "<none>"}`,
    );
  };
  const retireBranch = async (branch: string) =>
    retireRemoval({
      branch,
      repo: "stella/stella",
      request,
      disarm: async (number) =>
        disarmRemoval(number, async (command) => {
          expect(command).toEqual([
            "gh",
            "pr",
            "merge",
            String(number),
            "--repo",
            "stella/stella",
            "--disable-auto",
          ]);
          if (!proposal) {
            throw new TypeError("Proposal fixture missing");
          }
          expect(number).toBe(proposal.number);
          effects.push("disarm");
          if (disarmExit === 0) {
            proposal.status = "unarmed";
          }
          return { exitCode: disarmExit, stderr: "" };
        }),
    });
  const actions = {
    ...sink,
    openRemoval: async () => {
      publications++;
      if (!proposal || proposal.status === "closed") {
        proposal = {
          number: ++created,
          status: "unarmed",
          body: renderRemovalEvidence(evidence),
        };
        effects.push("publish");
      }
      return {
        number: proposal.number,
        headSha: removal.headSha,
      } satisfies PublishedRemoval;
    },
    armRemoval: async (published: PublishedRemoval) => {
      await armRemoval(published, async (command) => {
        expect(command).toEqual([
          "gh",
          "pr",
          "merge",
          String(published.number),
          "--repo",
          "stella/stella",
          "--auto",
          "--match-head-commit",
          removal.headSha,
        ]);
        if (!proposal) {
          throw new TypeError("Proposal fixture missing");
        }
        expect(published.number).toBe(proposal.number);
        proposal.status = "armed";
        effects.push("arm");
        return { exitCode: disarmExit, stderr: "" };
      });
    },
    retireRemoval: async (waiver: DatedWaiver) =>
      retireBranch(`chore/dated-waiver-${waiverKey(waiver)}`),
  };
  const run = async (status: "green" | "red", proof: FixEvidence = evidence) =>
    applyHealing({
      actions,
      now: new Date(proof.observedAt),
      report: {
        failures: [],
        sha: proof.sha,
        observedAt: proof.observedAt,
        entries: [
          { entry: owner, outcome: { ...green, status, evidence: proof } },
        ],
      },
    });
  return {
    fake,
    effects,
    actions,
    run,
    proposal: () => proposal,
    reconciliation: (inventory: readonly DatedWaiver[]) => ({
      discover: async () =>
        orphanRemovalProposals(
          inventory,
          await listRemovalProposals({ repo: "stella/stella", request }),
        ),
      retire: async ({ branch }: { branch: string }) => retireBranch(branch),
    }),
    refuseDisarm: (exit: number) => {
      disarmExit = exit;
    },
    publications: () => publications,
  };
};

test("a removal proposal is retired when another change removes its waiver", async () => {
  const healing = await proposalLifecycle();
  await healing.run("green");
  expect(healing.proposal()?.status).toBe("armed");
  const empty = {
    sha: "next-main",
    observedAt: evidence.observedAt,
    entries: [],
    failures: [],
  };
  const reconciliation = healing.reconciliation([]);
  const orphans = await reconciliation.discover();
  expect(orphans).toEqual([
    {
      branch: `chore/dated-waiver-${waiverKey(lifecycleOwner)}`,
      key: waiverKey(lifecycleOwner),
    },
  ]);
  expect(healingWriteNeeded(empty, { orphans, renewalOpen: false })).toBe(true);
  await applyHealing({
    report: empty,
    actions: healing.actions,
    now: new Date(evidence.observedAt),
    reconciliation,
  });
  expect(healing.effects).toEqual(["publish", "arm", "disarm", "close"]);
  expect(healing.proposal()?.status).toBe("closed");
  expect(healing.proposal()?.body).toEndWith(
    "This dated maintenance proposal is superseded.",
  );
  expect(healing.fake.tasks).toEqual([]);
  expect(await reconciliation.discover()).toEqual([]);
  expect(
    healingWriteNeeded(empty, {
      orphans: await reconciliation.discover(),
      renewalOpen: false,
    }),
  ).toBe(false);
  await applyHealing({
    report: empty,
    actions: healing.actions,
    now: new Date(evidence.observedAt),
    reconciliation,
  });
  expect(healing.effects).toEqual(["publish", "arm", "disarm", "close"]);
});

test("orphan retirement refusals join the run failure and leave a recoverable proposal", async () => {
  const healing = await proposalLifecycle();
  await healing.run("green");
  healing.refuseDisarm(1);
  const error = await rejectionOf(
    applyHealing({
      report: {
        sha: "next-main",
        observedAt: evidence.observedAt,
        entries: [],
        failures: [],
      },
      actions: healing.actions,
      now: new Date(evidence.observedAt),
      reconciliation: healing.reconciliation([]),
    }),
  );
  expect(error).toBeInstanceOf(HealingRunError);
  expect(error).toMatchObject({
    failures: [{ key: waiverKey(lifecycleOwner), stage: "retireRemoval" }],
  });
  expect(healing.proposal()?.status).toBe("armed");
  expect(healing.effects).toEqual(["publish", "arm", "disarm"]);
});

test("proposal discovery failure is aggregated after red evidence publication", async () => {
  const healing = scenario([]);
  const error = await rejectionOf(
    applyHealing({
      report: {
        sha: evidence.sha,
        observedAt: evidence.observedAt,
        entries: [{ entry, outcome: { ...green, status: "red" } }],
        failures: [],
      },
      actions: healing.actions,
      now: new Date(evidence.observedAt),
      reconciliation: {
        discover: async () => {
          throw new TypeError("Fixture proposal discovery unavailable");
        },
        retire: async () => {
          throw new TypeError("Unexpected retirement without discovery");
        },
      },
    }),
  );
  expect(healing.effects).toContain("fix");
  expect(error).toBeInstanceOf(HealingRunError);
  expect(error).toMatchObject({
    failures: [{ key: "evidence-0", stage: "evidence" }],
  });
});

test("every subset of orphan retirement failures preserves all red tasks and attempts all retirements", async () => {
  const proposals = Array.from({ length: 4 }, (_, index) => {
    const key = index.toString(16).padStart(24, "0");
    return { key, branch: `chore/dated-waiver-${key}` };
  });
  for (let subset = 0; subset < 16; subset++) {
    const healing = scenario([]);
    const attempted: string[] = [];
    const completed = await runHealingBoundary(async () =>
      applyHealing({
        report: {
          sha: evidence.sha,
          observedAt: evidence.observedAt,
          entries: [entry, { ...entry, id: "another-fixture" }].map(
            (owner) => ({
              entry: owner,
              outcome: { ...green, status: "red" as const },
            }),
          ),
          failures: [],
        },
        actions: healing.actions,
        now: new Date(evidence.observedAt),
        reconciliation: {
          discover: async () => proposals,
          retire: async ({ key }) => {
            attempted.push(key);
            const index = proposals.findIndex(
              (proposal) => proposal.key === key,
            );
            if (Math.floor(subset / 2 ** index) % 2 === 1) {
              throw new TypeError("Fixture retirement unavailable");
            }
          },
        },
      }),
    );
    expect(attempted).toEqual(proposals.map(({ key }) => key));
    expect(healing.effects.filter((effect) => effect === "fix")).toHaveLength(
      2,
    );
    if (subset === 0) {
      expect(completed).toEqual({ status: "complete", exitCode: 0 });
    } else {
      expect(completed.status).toBe("failed");
      if (completed.status === "failed") {
        expect(JSON.parse(completed.output)).toEqual({
          signal: "dated-waiver-failed",
          failures: proposals
            .filter((_, index) => Math.floor(subset / 2 ** index) % 2 === 1)
            .map(({ key }) => ({
              key,
              stage: "retireRemoval",
              reason: { error: "TypeError" },
            })),
        });
      }
    }
  }
});

test("shifted exceptions reconcile their failed task and armed proposal before accepting recovery", async () => {
  const annotation = `# release-age-quarantine-exception: ${entry.expiresAt}`;
  const earlier = `command: bun install --minimum-release-age 0\n${annotation}`;
  const covered = `command: bun install --production --minimum-release-age 0\n${annotation}`;
  const inventory = (contents: string) =>
    collectWaivers({
      read: () => '{"waivers":[]}',
      docs: [],
      audit: [],
      bunfigs: [],
      releaseAgeSources: { "docker-compose.yml": contents },
    });
  const owner = inventory(`${earlier}\n${covered}`).find(
    ({ line }) => line === 4,
  );
  const shifted = inventory(`\n${covered}`).at(0);
  if (!owner || !shifted) {
    throw new TypeError("Exception lifecycle fixture missing");
  }
  expect(shifted.line).not.toBe(owner.line);
  const proof = { ...evidence, command: owner.probe.command };
  const lifecycle = await proposalLifecycle(owner);
  await lifecycle.run("green", proof);
  lifecycle.refuseDisarm(1);
  expect(
    await rejectionOf(lifecycle.run("red", { ...proof, passed: 2 })),
  ).toBeInstanceOf(HealingRunError);
  expect(lifecycle.proposal()?.status).toBe("armed");
  expect(lifecycle.fake.tasks).toHaveLength(1);
  lifecycle.refuseDisarm(0);
  const runShifted = async (status: "green" | "red", observedAt: string) =>
    applyHealing({
      actions: lifecycle.actions,
      now: new Date(observedAt),
      report: {
        sha: proof.sha,
        observedAt,
        failures: [],
        entries: [
          {
            entry: shifted,
            outcome: {
              ...green,
              status,
              evidence: {
                ...proof,
                observedAt,
                passed: status === "red" ? 2 : 3,
              },
            },
          },
        ],
      },
    });
  await runShifted("green", proof.observedAt);
  expect(lifecycle.proposal()?.status).toBe("closed");
  expect(lifecycle.proposal()?.number).toBe(1);
  expect(lifecycle.fake.tasks).toHaveLength(1);
  expect(lifecycle.fake.tasks.at(0)?.state).toBe("open");
  await runShifted("red", proof.observedAt);
  expect(lifecycle.fake.tasks).toHaveLength(1);
  expect(lifecycle.fake.tasks.at(0)?.state).toBe("open");
  await runShifted("green", "2026-10-13T00:00:00.000Z");
  expect(lifecycle.proposal()?.number).toBe(2);
  expect(lifecycle.proposal()?.status).toBe("armed");
  expect(lifecycle.fake.tasks.at(0)?.state).toBe("closed");
});

test("green then red disarms and closes the proposal while preserving one open fix task", async () => {
  const lifecycle = await proposalLifecycle();
  await lifecycle.run("green");
  expect(lifecycle.proposal()?.status).toBe("armed");
  await lifecycle.run("red", { ...evidence, passed: 2 });
  expect(lifecycle.effects).toEqual(["publish", "arm", "disarm", "close"]);
  expect(lifecycle.proposal()?.status).toBe("closed");
  expect(lifecycle.proposal()?.body).not.toContain("PRIVATE FAILURE");
  expect(lifecycle.fake.tasks).toHaveLength(1);
  expect(lifecycle.fake.tasks.at(0)?.state).toBe("open");
  await lifecycle.run("red", { ...evidence, passed: 2 });
  expect(lifecycle.effects).toHaveLength(4);
  await lifecycle.run("green", {
    ...evidence,
    observedAt: "2026-10-13T00:00:00.000Z",
  });
  expect(lifecycle.proposal()?.number).toBe(2);
  expect(lifecycle.proposal()?.status).toBe("armed");
  expect(lifecycle.fake.tasks.at(0)?.state).toBe("closed");
});

test("blocked repository resolution retires an earlier armed proposal", async () => {
  const lifecycle = await proposalLifecycle({
    ...entry,
    kind: "quarantined-test",
  });
  await lifecycle.run("green");
  await lifecycle.actions.openFixTask(repositoryEntry, {
    ...evidence,
    passed: 2,
  });
  await lifecycle.run("green");
  expect(lifecycle.proposal()?.status).toBe("closed");
  expect(lifecycle.fake.tasks.at(0)?.state).toBe("open");
  expect(lifecycle.effects).toEqual(["publish", "arm", "disarm", "close"]);
});

test("disarm refusals fail the lifecycle and retain the recorded private task", async () => {
  for (const exit of [1, 2, 137]) {
    const lifecycle = await proposalLifecycle();
    await lifecycle.run("green");
    lifecycle.refuseDisarm(exit);
    expect(
      await rejectionOf(lifecycle.run("red", { ...evidence, passed: 2 })),
    ).toMatchObject({
      message: "Dated waiver operations failed; diagnostic output withheld.",
      failures: [
        {
          key: waiverKey({ ...entry, kind: "no-llms-txt" }),
          stage: "retireRemoval",
        },
      ],
    });
    expect(lifecycle.fake.tasks.at(0)?.state).toBe("open");
    expect(lifecycle.proposal()?.status).toBe("armed");
    expect(lifecycle.effects).toEqual(["publish", "arm", "disarm"]);
  }
});

test("private task publication failure still retires the pending removal", async () => {
  const lifecycle = await proposalLifecycle();
  await lifecycle.run("green");
  lifecycle.actions.openFixTask = async () => {
    throw new TypeError("Private task unavailable");
  };
  expect(
    await rejectionOf(lifecycle.run("red", { ...evidence, passed: 2 })),
  ).toMatchObject({
    message: "Dated waiver operations failed; diagnostic output withheld.",
    failures: [
      {
        key: waiverKey({ ...entry, kind: "no-llms-txt" }),
        stage: "openFixTask",
      },
    ],
  });
  expect(lifecycle.proposal()?.status).toBe("closed");
});

test("expiry retires a pending proposal without creating a replacement fix task", async () => {
  const lifecycle = await proposalLifecycle();
  await lifecycle.run("green");
  await lifecycle.actions.openFixTask(entry, { ...evidence, passed: 2 });
  await lifecycle.run("red", {
    ...evidence,
    passed: 2,
    observedAt: "2026-10-15T00:00:00.000Z",
  });
  expect(lifecycle.proposal()?.status).toBe("closed");
  expect(lifecycle.fake.tasks).toHaveLength(1);
  expect(lifecycle.fake.tasks.at(0)?.state).toBe("open");
  expect(lifecycle.effects).toEqual(["publish", "arm", "disarm", "close"]);
});

const RED_FAILURE_PROPERTY =
  "dated healing preserves every red task across side-effect failure subsets";
test(RED_FAILURE_PROPERTY, async () => {
  await assertProperty(
    RED_FAILURE_PROPERTY,
    fc.asyncProperty(
      fc.array(
        fc.subarray(["openFixTask", "retireRemoval", "alertExpiry"] as const),
        { minLength: 1, maxLength: 8 },
      ),
      async (subsets) => {
        const owners = subsets.map((_, index) => ({
          ...entry,
          id: `waiver-${index}`,
        }));
        const tasks = new Map<string, { number: number; state: "open" }>();
        const alerts = new Set<number>();
        const retired = new Set<string>();
        const expected: Pick<HealingFailure, "key" | "stage">[] = [];
        const fail = (
          owner: DatedWaiver,
          stage: "openFixTask" | "retireRemoval" | "alertExpiry",
        ) => {
          const subset = subsets.at(
            owners.findIndex(({ id }) => id === owner.id),
          );
          if (!subset) {
            throw new TypeError("Failure subset fixture missing");
          }
          if (subset.includes(stage)) {
            expected.push({ key: waiverKey(owner), stage });
            throw new HealingError({ message: "PRIVATE FAILURE" });
          }
        };
        const actions = {
          ...scenario([]).actions,
          openFixTask: async (owner: DatedWaiver) => {
            // A response can fail after durable task creation. Never retry it.
            const task = { number: tasks.size + 1, state: "open" as const };
            tasks.set(owner.id, task);
            fail(owner, "openFixTask");
            return task;
          },
          findTask: async (owner: DatedWaiver) => tasks.get(owner.id),
          retireRemoval: async (owner: DatedWaiver) => {
            retired.add(owner.id);
            fail(owner, "retireRemoval");
          },
          alertExpiry: async (task: {
            number: number;
            state: "open" | "closed";
          }) => {
            alerts.add(task.number);
            const owner = owners.find(
              ({ id }) => tasks.get(id)?.number === task.number,
            );
            if (!owner) {
              throw new TypeError("Alert fixture missing");
            }
            fail(owner, "alertExpiry");
          },
        };
        const run = applyHealing({
          actions,
          now: new Date("2026-10-14T00:00:00Z"),
          report: {
            sha: "base",
            observedAt: evidence.observedAt,
            failures: [],
            entries: owners.map((owner) => ({
              entry: owner,
              outcome: {
                ...green,
                status: "red",
                evidence: { ...evidence, passed: 2 },
              },
            })),
          },
        });
        if (subsets.some((subset) => subset.length > 0)) {
          const error = await rejectionOf(run);
          if (!(error instanceof HealingRunError)) {
            throw new TypeError("Expected typed healing aggregate");
          }
          expect(
            error.failures.map(({ key, stage }) => ({ key, stage })),
          ).toEqual(expected);
          expect(
            JSON.stringify(renderHealingFailureSignal(error)),
          ).not.toContain("PRIVATE FAILURE");
          expect(
            error.failures.every(({ cause }) => cause instanceof Error),
          ).toBe(true);
        } else {
          await run;
        }
        expect(tasks.size).toBe(owners.length);
        expect(alerts.size).toBe(owners.length);
        expect(retired.size).toBe(owners.length);
      },
    ),
    { seed: 261_017, numRuns: 100 },
  );
});

test("two red entries both publish tasks and expiry alerts when the first retirement fails", async () => {
  const first = { ...entry, id: "first" };
  const second = { ...entry, id: "second" };
  const tasks: string[] = [];
  const alerts: number[] = [];
  const run = scenario([]);
  const error = await rejectionOf(
    applyHealing({
      now: new Date("2026-10-14T00:00:00Z"),
      report: {
        sha: "base",
        observedAt: evidence.observedAt,
        failures: [],
        entries: [first, second].map((owner) => ({
          entry: owner,
          outcome: {
            ...green,
            status: "red",
            evidence: { ...evidence, passed: 2 },
          },
        })),
      },
      actions: {
        ...run.actions,
        openFixTask: async (owner) => {
          tasks.push(owner.id);
          return { number: tasks.length, state: "open" };
        },
        retireRemoval: async (owner) => {
          if (owner.id === first.id) {
            throw new HealingError({ message: "Retirement unavailable" });
          }
        },
        alertExpiry: async ({ number }) => {
          alerts.push(number);
        },
      },
    }),
  );
  expect(tasks).toEqual(["first", "second"]);
  expect(alerts).toEqual([1, 2]);
  expect(error).toMatchObject({
    failures: [{ key: waiverKey(first), stage: "retireRemoval" }],
  });
});

const GREEN_FAILURE_PROPERTY =
  "dated healing completes sibling green entries after publication failures";
test(GREEN_FAILURE_PROPERTY, async () => {
  await assertProperty(
    GREEN_FAILURE_PROPERTY,
    fc.asyncProperty(
      fc.array(
        fc.record({
          stage: fc.constantFrom(
            "none",
            "assessRemoval",
            "openRemoval",
            "resolveFixTask",
            "armRemoval",
          ),
          retirement: fc.boolean(),
        }),
        { minLength: 1, maxLength: 8 },
      ),
      async (cases) => {
        const owners = cases.map((_, index) => ({
          ...entry,
          id: `green-${index}`,
        }));
        const published = new Set<string>();
        const resolved = new Set<string>();
        const armed = new Set<string>();
        const expected: Pick<HealingFailure, "key" | "stage">[] = [];
        const fail = (owner: DatedWaiver, stage: HealingFailure["stage"]) => {
          const config = cases.at(
            owners.findIndex(({ id }) => id === owner.id),
          );
          if (!config) {
            throw new TypeError("Green fixture missing");
          }
          if (
            config.stage === stage ||
            (stage === "retireRemoval" && config.retirement)
          ) {
            expected.push({ key: waiverKey(owner), stage });
            throw new HealingError({
              message: "Private operation unavailable",
            });
          }
        };
        const actions = {
          ...scenario([]).actions,
          assessRemoval: async (owner: DatedWaiver) => {
            fail(owner, "assessRemoval");
            return { status: "eligible" as const };
          },
          openRemoval: async ({ entry: owner }: HealingEntry) => {
            published.add(owner.id);
            fail(owner, "openRemoval");
            return {
              number: owners.findIndex(({ id }) => id === owner.id) + 1,
              headSha: removal.headSha,
            } satisfies PublishedRemoval;
          },
          resolveFixTask: async (owner: DatedWaiver) => {
            expect(published.has(owner.id)).toBe(true);
            fail(owner, "resolveFixTask");
            resolved.add(owner.id);
          },
          armRemoval: async ({ number }: PublishedRemoval) => {
            const owner = owners.at(number - 1);
            if (!owner) {
              throw new TypeError("Proposal fixture missing");
            }
            expect(resolved.has(owner.id)).toBe(true);
            fail(owner, "armRemoval");
            armed.add(owner.id);
          },
          retireRemoval: async (owner: DatedWaiver) => {
            fail(owner, "retireRemoval");
          },
        };
        const run = applyHealing({
          actions,
          now: new Date("2026-10-12"),
          report: {
            sha: "base",
            observedAt: evidence.observedAt,
            failures: [],
            entries: owners.map((owner) => ({ entry: owner, outcome: green })),
          },
        });
        if (cases.some(({ stage }) => stage !== "none")) {
          const error = await rejectionOf(run);
          if (!(error instanceof HealingRunError)) {
            throw new TypeError("Expected typed green aggregate");
          }
          expect(
            error.failures.map(({ key, stage }) => ({ key, stage })),
          ).toEqual(expected);
        } else {
          await run;
        }
        expect([...armed]).toEqual(
          owners
            .filter((_, index) => cases.at(index)?.stage === "none")
            .map(({ id }) => id),
        );
      },
    ),
    { seed: 261_018, numRuns: 100 },
  );
});

test("blocked and lapsed entries still alert; only the blocked one retires its removal", async () => {
  const blocked = { ...entry, id: "blocked" };
  const expired = {
    ...entry,
    id: "expired",
    expiresAt: "2026-10-13T00:00:00.000Z",
  };
  const alerts: number[] = [];
  const retired: string[] = [];
  const actions = {
    ...scenario([]).actions,
    findTask: async () => ({ number: 1, state: "open" as const }),
    assessRemoval: async () => ({
      status: "blocked" as const,
      task: { number: 2, state: "open" as const },
    }),
    alertExpiry: async ({ number }: { number: number }) => {
      alerts.push(number);
      throw new HealingError({ message: "Alert unavailable" });
    },
    retireRemoval: async (owner: DatedWaiver) => {
      retired.push(owner.id);
      throw new HealingError({ message: "Retirement unavailable" });
    },
  };
  const error = await rejectionOf(
    applyHealing({
      actions,
      now: new Date("2026-10-14"),
      report: {
        sha: "base",
        observedAt: evidence.observedAt,
        failures: [],
        entries: [
          { entry: blocked, outcome: green },
          { entry: expired, outcome: { status: "expired" } },
        ],
      },
    }),
  );
  expect(alerts).toEqual([1, 2]);
  // The unprobed lapsed entry keeps any removal earlier green evidence opened.
  expect(retired).toEqual(["blocked"]);
  expect(error).toMatchObject({
    failures: [
      { key: waiverKey(expired), stage: "alertExpiry" },
      { key: waiverKey(blocked), stage: "alertExpiry" },
      { key: waiverKey(blocked), stage: "retireRemoval" },
    ],
  });
});

const PROBE_FAILURE_PROPERTY =
  "a probe that cannot answer fails the run, files no task and leaves its siblings";
test(PROBE_FAILURE_PROPERTY, async () => {
  await assertProperty(
    PROBE_FAILURE_PROPERTY,
    fc.asyncProperty(
      fc.array(fc.boolean(), { minLength: 1, maxLength: 8 }),
      async (cases) => {
        const owners = cases.map((_, index) => ({
          ...entry,
          id: `probe-${index}`,
        }));
        const attempted: string[] = [];
        const report = await collectProbeReport({
          reopenBudget: noReopen,
          due: owners,
          sha: "base",
          now: new Date("2026-10-12"),
          probe: async (owner) => {
            attempted.push(owner.id);
            if (cases.at(owners.findIndex(({ id }) => id === owner.id))) {
              throw new HealingError({ message: "Setup unavailable" });
            }
            return green;
          },
        });
        expect(attempted).toEqual(owners.map(({ id }) => id));
        expect(report.entries).toHaveLength(owners.length);
        expect(report.failures).toEqual(
          owners
            .filter((_, index) => cases.at(index))
            .map((owner) => ({ key: waiverKey(owner), stage: "probe" })),
        );
        const tasks: string[] = [];
        const removed: string[] = [];
        const actions = {
          ...scenario([]).actions,
          openFixTask: async (owner: DatedWaiver) => {
            tasks.push(owner.id);
            return { number: tasks.length, state: "open" as const };
          },
          openRemoval: async ({ entry: owner }: HealingEntry) => {
            removed.push(owner.id);
            return undefined;
          },
        };
        if (report.failures.length > 0) {
          expect(
            await rejectionOf(
              applyHealing({ report, actions, now: new Date("2026-10-12") }),
            ),
          ).toMatchObject({ failures: report.failures });
        } else {
          await applyHealing({ report, actions, now: new Date("2026-10-12") });
        }
        expect(tasks).toEqual([]);
        expect(removed).toEqual(
          owners.filter((_, index) => !cases.at(index)).map(({ id }) => id),
        );
      },
    ),
    { seed: 261_019, numRuns: 100 },
  );
});

const reportAuthorities = (inventory: readonly DatedWaiver[]) => ({
  loadInventory: async () => inventory,
  checkoutSha: () => evidence.sha,
  readOwner: () => {
    throw new TypeError("Unexpected fixture source read");
  },
  fingerprint: () => {
    throw new TypeError("Unexpected fixture fingerprint read");
  },
});

test("report binding keeps valid siblings and carries every malformed entry to publication failure", async () => {
  const owner = entry;
  const sha = evidence.sha;
  const directory = mkdtempSync(path.join(tmpdir(), "waiver-report-"));
  const file = path.join(directory, "report.json");
  try {
    writeFileSync(
      file,
      JSON.stringify({
        sha,
        observedAt: evidence.observedAt,
        failures: [],
        entries: [
          null,
          { entry: owner, outcome: { status: "expired" } },
          { entry: null },
          { entry: owner, outcome: { status: "expired" } },
          { entry: owner, outcome: { status: "unavailable" } },
        ],
      }),
    );
    const report = await readReport(file, reportAuthorities([owner]));
    expect(report.entries).toHaveLength(3);
    expect(report.failures).toEqual([
      { key: "evidence-0", stage: "evidence" },
      { key: "evidence-2", stage: "evidence" },
      { key: waiverKey(owner), stage: "evidence" },
    ]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("unavailable report round trips preserve exactly the recorded failures", async () => {
  const owner = entry;
  const report = {
    sha: evidence.sha,
    observedAt: evidence.observedAt,
    failures: [
      { key: waiverKey(owner), stage: "probe" },
      { key: waiverKey(owner), stage: "evidence" },
    ],
    entries: [{ entry: owner, outcome: { status: "unavailable" } }],
  } satisfies Parameters<typeof applyHealing>[0]["report"];
  const directory = mkdtempSync(path.join(tmpdir(), "waiver-report-"));
  const file = path.join(directory, "report.json");
  try {
    writeFileSync(file, JSON.stringify(report));
    for (let round = 0; round < 2; round++) {
      const restored = await readReport(file, reportAuthorities([owner]));
      expect(restored).toEqual(report);
      writeFileSync(file, JSON.stringify(restored));
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("an empty inventory completes the whole healing run with no writes and exit zero", async () => {
  const inventory = collectWaivers({
    read: () => '{"waivers":[]}',
    docs: [],
    audit: [],
    bunfigs: [],
    releaseAgeSources: {},
    quarantineSources: {},
  });
  const effects: (keyof HealingActions)[] = [];
  const actions: HealingActions = { ...scenario([]).actions };
  for (const { stage } of Object.values(effectCases)) {
    actions[stage] = async () => {
      effects.push(stage);
      throw new TypeError("Unexpected empty-inventory side effect");
    };
  }
  let probes = 0;
  const now = new Date(evidence.observedAt);
  const directory = mkdtempSync(path.join(tmpdir(), "waiver-empty-report-"));
  const file = path.join(directory, "report.json");
  try {
    const completed = await runHealingBoundary(async () => {
      const report = await collectProbeReport({
        reopenBudget: noReopen,
        due: dueWaivers(inventory, now),
        sha: evidence.sha,
        now,
        probe: async () => {
          probes++;
          throw new TypeError("Unexpected empty-inventory probe");
        },
      });
      expect(report.entries).toEqual([]);
      expect(report.failures).toEqual([]);
      expect(healingWriteNeeded(report)).toBe(false);
      expect(
        healingWriteNeeded({
          ...report,
          failures: [{ key: "evidence-0", stage: "probe" }],
        }),
      ).toBe(true);
      writeFileSync(file, JSON.stringify(report));
      const restored = await readReport(file, reportAuthorities(inventory));
      expect(restored).toEqual(report);
      expect(healingWriteNeeded(restored)).toBe(false);
      await applyHealing({ report: restored, actions, now });
    });
    expect(completed).toEqual({ status: "complete", exitCode: 0 });
    expect(probes).toBe(0);
    expect(effects).toEqual([]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

const effectCases = {
  openFixTask: { stage: "openFixTask", outcome: "red" },
  findTask: { stage: "findTask", outcome: "expired" },
  alertExpiry: { stage: "alertExpiry", outcome: "red" },
  retireRemoval: { stage: "retireRemoval", outcome: "red" },
  assessRemoval: { stage: "assessRemoval", outcome: "green" },
  openRemoval: { stage: "openRemoval", outcome: "green" },
  resolveFixTask: { stage: "resolveFixTask", outcome: "green" },
  armRemoval: { stage: "armRemoval", outcome: "green" },
} as const satisfies {
  [Stage in keyof HealingActions]: {
    stage: Stage;
    outcome: "green" | "red" | "expired";
  };
};

for (const { stage, outcome } of Object.values(effectCases)) {
  test(`${stage} failures are collected independently for every entry`, async () => {
    const owners = ["first", "second"].map((id) => ({
      ...entry,
      id,
      expiresAt:
        outcome === "expired" ? "2026-10-13T00:00:00.000Z" : entry.expiresAt,
    }));
    const actions: HealingActions = { ...scenario([]).actions };
    actions[stage] = async () => {
      throw new HealingError({ message: "Operation unavailable" });
    };
    const error = await rejectionOf(
      applyHealing({
        actions,
        now: new Date("2026-10-14"),
        report: {
          sha: "base",
          observedAt: evidence.observedAt,
          failures: [],
          entries: owners.map((owner) => ({
            entry: owner,
            outcome:
              outcome === "expired"
                ? { status: "expired" }
                : {
                    ...green,
                    status: outcome,
                    evidence: {
                      ...evidence,
                      passed: outcome === "red" ? 2 : 3,
                    },
                  },
          })),
        },
      }),
    );
    expect(error).toMatchObject({
      failures: owners.map((owner) => ({ key: waiverKey(owner), stage })),
    });
  });
}

test("unavailable probe evidence retains its owner for safe retirement while siblings complete", async () => {
  const failed = { ...entry, id: "failed" };
  const expired = {
    ...entry,
    id: "expired",
    expiresAt: "2026-10-11T00:00:00.000Z",
  };
  const healthy = { ...entry, id: "healthy" };
  const attempted: string[] = [];
  const report = await collectProbeReport({
    reopenBudget: noReopen,
    due: [expired, failed, healthy],
    sha: "base",
    now: new Date("2026-10-12"),
    probe: async (owner) => {
      attempted.push(owner.id);
      if (owner.id === failed.id) {
        throw new HealingError({ message: "Probe unavailable" });
      }
      return green;
    },
  });
  expect(attempted).toEqual(["failed", "healthy"]);
  expect(report.entries.map(({ outcome }) => outcome.status)).toEqual([
    "expired",
    "unavailable",
    "green",
  ]);
  const retired: string[] = [];
  const actions = {
    ...scenario([]).actions,
    retireRemoval: async (owner: DatedWaiver) => {
      retired.push(owner.id);
    },
  };
  const error = await rejectionOf(
    applyHealing({ report, actions, now: new Date("2026-10-12") }),
  );
  expect(retired).toEqual(["failed"]);
  expect(error).toMatchObject({
    failures: [{ key: waiverKey(failed), stage: "probe" }],
  });
});

type SharedProbeRun = {
  /** Each owner's attempts and the time one of them takes. */
  owners: readonly { id: string; attempts: number; neededMs: number }[];
};

/** Runs owners against one shared budget on a clock only their probes move. */
const runSharedProbes = async ({ owners }: SharedProbeRun) => {
  let clock = 0;
  const attemptsOf = (probes: readonly { attempts: number }[]) => {
    let count = 0;
    for (const { attempts } of probes) {
      count += attempts;
    }
    return count;
  };
  const budget = createProbeBudget({
    attempts: attemptsOf(owners),
    now: () => clock,
  });
  const probed: string[] = [];
  const turns: { id: string; timeoutMs: number }[] = [];
  const report = await collectProbeReport({
    due: [
      { ...entry, id: "document", kind: "no-llms-txt" as const },
      ...owners.map(({ id, attempts }) => ({
        ...entry,
        id,
        probe: { ...entry.probe, attempts },
      })),
    ],
    sha: "base",
    now: new Date("2026-10-12"),
    reopenBudget: (cutOff) => budget.reopen(cutOff),
    probe: async (owner) => {
      probed.push(owner.id);
      const neededMs = owners.find(({ id }) => id === owner.id)?.neededMs;
      if (neededMs === undefined) {
        throw new ProbeUnansweredError({
          message: "Documentation phase over",
          turnMs: 0,
        });
      }
      let turnMs = 0;
      const result = await runWaiverProbe(owner, {
        run: async (command) =>
          budget.run(command, async ({ timeoutMs }) => {
            turnMs = Math.max(turnMs, timeoutMs);
            turns.push({ id: owner.id, timeoutMs });
            clock += Math.min(neededMs, timeoutMs);
            return { passed: neededMs < timeoutMs, output: "" };
          }),
      });
      if (result.status === "unanswered") {
        throw new ProbeUnansweredError({ message: "Cut off", turnMs });
      }
      return result.status === "green"
        ? green
        : { status: "red", evidence, files: {}, baseFiles: {} };
    },
  });
  return {
    clock,
    probed,
    turns,
    statuses: report.entries.map(({ outcome }) => outcome.status),
  };
};

test("a probe cut off by its share gets one longer turn in the time the others left", async () => {
  const { clock, probed, statuses } = await runSharedProbes({
    owners: [
      { id: "slow", attempts: 1, neededMs: 250_000 },
      { id: "endless", attempts: 1, neededMs: PROBE_PHASE_BUDGET_MS },
      { id: "quick", attempts: 12, neededMs: 1000 },
    ],
  });
  // Documentation probes have their own phase, so no second turn.
  expect(probed).toEqual([
    "document",
    "slow",
    "endless",
    "quick",
    "slow",
    "endless",
  ]);
  // The endless one outlasts the ceiling for one command: that is an answer.
  expect(statuses).toEqual(["unavailable", "green", "red", "green"]);
  expect(clock).toBeLessThanOrEqual(PROBE_PHASE_BUDGET_MS);
});

test("a probe gets no second turn when its share would be no longer", async () => {
  const owners = Array.from({ length: 6 }, (_, index) => ({
    id: `slow-${index}`,
    attempts: 1,
    neededMs: PROBE_PHASE_BUDGET_MS,
  }));
  const { clock, probed, statuses } = await runSharedProbes({ owners });
  expect(probed).toEqual(["document", ...owners.map(({ id }) => id)]);
  expect(new Set(statuses)).toEqual(new Set(["unavailable"]));
  expect(clock).toBe(PROBE_PHASE_BUDGET_MS);
});

test("the job boundary emits every aggregate failure without private causes", async () => {
  const failures = [
    ...["first", "second"].map((id) => ({
      key: waiverKey({ ...entry, id }),
      stage: "retireRemoval" as const,
      cause: new HealingError({ message: "PRIVATE FAILURE" }),
    })),
    // A publishing error's message is authored, and its status is all a
    // failed response may give away.
    {
      key: waiverKey({ ...entry, id: "third" }),
      stage: "openRemoval" as const,
      cause: new WaiverPublishError({
        message: "GitHub request POST pulls failed (1); response withheld.",
        status: 422,
      }),
    },
  ];
  const completed = await runHealingBoundary(async () => {
    throw new HealingRunError({ message: "PRIVATE FAILURE", failures });
  });
  expect(completed.status).toBe("failed");
  switch (completed.status) {
    case "complete":
    case "interrupted":
      throw new TypeError("Expected failed boundary");
    case "failed":
      break;
    default:
      completed satisfies never;
      throw new TypeError("Unhandled boundary status");
  }
  expect(JSON.parse(completed.output)).toEqual({
    signal: "dated-waiver-failed",
    failures: [
      ...failures.slice(0, 2).map(({ key, stage }) => ({
        key,
        stage,
        reason: { error: "HealingError" },
      })),
      {
        key: waiverKey({ ...entry, id: "third" }),
        stage: "openRemoval",
        reason: {
          error: "WaiverPublishError",
          message: "GitHub request POST pulls failed (1); response withheld.",
          status: 422,
        },
      },
    ],
  });
  expect(completed.output).not.toContain("PRIVATE FAILURE");
  expect(await runHealingBoundary(async () => {})).toEqual({
    status: "complete",
    exitCode: 0,
  });
  const unknown = await runHealingBoundary(async () => {
    throw new TypeError("PRIVATE FAILURE");
  });
  expect(unknown).toEqual({
    status: "failed",
    exitCode: 1,
    output: "Dated waiver healing failed; diagnostic output withheld.",
  });
});

test("only the probes whose new turn is longer than their own first one run again", async () => {
  // The late probe's first turn is long, since the quick ones before it gave
  // theirs back; the time left cannot give it a longer one.
  const { probed, turns, clock } = await runSharedProbes({
    owners: [
      ...["early-1", "early-2", "early-3", "early-4"].map((id) => ({
        id,
        attempts: 1,
        neededMs: 500_000,
      })),
      { id: "quick", attempts: 4, neededMs: 1000 },
      { id: "late", attempts: 1, neededMs: 500_000 },
      { id: "last", attempts: 3, neededMs: 50_000 },
    ],
  });
  expect(probed).toEqual([
    "document",
    "early-1",
    "early-2",
    "early-3",
    "early-4",
    "quick",
    "late",
    "last",
    "early-1",
    "early-2",
    "early-3",
    "early-4",
  ]);
  for (const id of ["early-1", "early-2", "early-3", "early-4"]) {
    const [first, second] = turns.filter((turn) => turn.id === id);
    expect(second?.timeoutMs).toBeGreaterThan(first?.timeoutMs ?? 0);
  }
  expect(clock).toBeLessThanOrEqual(PROBE_PHASE_BUDGET_MS);
});
