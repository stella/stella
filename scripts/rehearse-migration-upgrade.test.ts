import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import * as v from "valibot";

import { CHECKOUT_RETRY_MINUTES } from "./ci-job-classification/checkout-actions";

// Base schema, seed and the contending writer before the upgrade starts:
// measured 5 min 23 s on a hosted runner (10-19), with headroom, plus the
// preparation cap and each API boot's own bound (the base release, the served
// release, the rollout the drain runs beside, and the final candidate).
const SETUP_ALLOWANCE_MINUTES = 22;
// Checkout and install before the rehearsal step, which have no deadline of
// their own, with one checkout retry; the setup steps that do add theirs.
const JOB_SETUP_ALLOWANCE_MINUTES = 4 + CHECKOUT_RETRY_MINUTES;

const script = readFileSync(
  new URL("rehearse-migration-upgrade.sh", import.meta.url),
  "utf-8",
);
const workflow = v.parse(
  v.object({
    jobs: v.looseObject({
      "migration-upgrade-rehearsal": v.looseObject({
        "timeout-minutes": v.number(),
        steps: v.array(
          v.looseObject({
            name: v.optional(v.string()),
            "timeout-minutes": v.optional(v.number()),
          }),
        ),
      }),
    }),
  }),
  Bun.YAML.parse(
    readFileSync(
      new URL("../.github/workflows/ci.yml", import.meta.url),
      "utf-8",
    ),
  ),
);

// The script owns the rehearsal budgets; the workflow cap must never cut the
// rehearsal short inside them (it did: a 9 min step against a 900 s budget).
test("the rehearsal step and job timeouts derive from the script's own budget", () => {
  const budgetSeconds = Number(
    /^budget="\$\{REHEARSAL_MIGRATE_BUDGET_SECONDS:-(\d+)\}"$/mu.exec(
      script,
    )?.[1],
  );
  expect(Number.isInteger(budgetSeconds) && budgetSeconds > 0).toBe(true);
  // The upgrade and its fixed-point rerun each run under the budget; the
  // pending online drain runs in what the deploy's migrate left of the
  // upgrade's, so the two budgets still bound every migration run.
  expect(script.match(/timeout --foreground "\$budget"/gu)).toHaveLength(2);
  expect(script).toContain("drain_budget=$((budget - upgrade_seconds))");
  expect(script.match(/timeout --foreground "\$drain_budget"/gu)).toHaveLength(
    1,
  );

  const job = workflow.jobs["migration-upgrade-rehearsal"];
  const stepIndex = job.steps.findIndex(
    ({ name }) =>
      name === "Rehearse the upgrade from the promoted release at scale",
  );
  expect(stepIndex).toBeGreaterThan(0);
  const stepMinutes =
    SETUP_ALLOWANCE_MINUTES + Math.ceil((2 * budgetSeconds) / 60);
  expect(job.steps[stepIndex]?.["timeout-minutes"]).toBe(stepMinutes);
  // Each setup step before the rehearsal may run to its own deadline (its
  // image pulls retry within it), and so may the confirmation after it, so the
  // job holds all of them in turn.
  expect(job.steps[stepIndex + 1]?.name).toBe(
    "Confirm production still serves the rehearsed release",
  );
  const setupMinutes = [
    ...job.steps.slice(0, stepIndex),
    ...job.steps.slice(stepIndex + 1, stepIndex + 2),
  ].reduce((total, setup) => total + (setup["timeout-minutes"] ?? 0), 0);
  expect(job["timeout-minutes"]).toBe(
    stepMinutes + setupMinutes + JOB_SETUP_ALLOWANCE_MINUTES,
  );
});

test("real readiness retains service, image and credential ownership", () => {
  expect(script).toContain(
    '--pull-compose "$repo_root/docker-compose.yml" rustfs gotenberg rustfs-setup',
  );
  expect(script).toContain("--wait-timeout 60 rustfs gotenberg");
  expect(script).toContain("run --pull never --rm --no-deps rustfs-setup");
  expect(script).toContain("services.rustfs.environment.RUSTFS_ACCESS_KEY");
  expect(script).toContain("services.rustfs.environment.RUSTFS_SECRET_KEY");
  expect(script).toContain("S3_CREDENTIALS_PROVIDER=env");
  expect(script).toContain("GOTENBERG_URL=http://127.0.0.1:3003");
  expect(script).not.toContain("SCHEDULED_JOBS_MODE=disabled");
  expect(script).toContain('--pull "$repo_root/apps/api/Dockerfile"');
  expect(script).toContain('--build "$repo_root/apps/api/Dockerfile"');
  expect(script).not.toContain("docker build ");
  expect(script).toContain('--rehearsal-online-repair-report "$repair_report"');
  expect(script).toContain('repair_report="$runtime_dir/repairs.jsonl"');
  const setupSeconds =
    8 * 60 +
    Number(
      /--kill-after=5 (\d+) bash -c.*prepare_dependencies/u.exec(script)?.[1],
    ) +
    (script.match(/^(?:boot|start)_until_ready "/gmu)?.length ?? 0) *
      Number(/--kill-after=5 (\d+) bash -c.*boot_api/u.exec(script)?.[1]);
  expect(setupSeconds / 60).toBe(SETUP_ALLOWANCE_MINUTES);
  const names = workflow.jobs["migration-upgrade-rehearsal"].steps.map(
    ({ name }) => name,
  );
  expect(names.indexOf("Drop the registry credential")).toBeLessThan(
    names.indexOf("Rehearse the upgrade from the promoted release at scale"),
  );
  expect(names.indexOf("Remove workflow tooling")).toBeGreaterThan(
    names.indexOf("Rehearse the upgrade from the promoted release at scale"),
  );
});

// These processes certify orchestration, not actual Docker or dependency health.
const fakeDocker = `#!${process.execPath}
import { appendFileSync, existsSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
const state = process.env.REHEARSAL_TEST_STATE;
appendFileSync(path.join(state, "events"), "docker " + args.join(" ") + "\\n");
const nameIndex = args.indexOf("--name");
const name = nameIndex >= 0 ? args[nameIndex + 1] : args.at(-1);
const container = path.join(state, name ?? "none");
const failure = process.env.REHEARSAL_TEST_FAILURE;
const servedRefuses = failure === "served-refuses" && (name ?? "").endsWith("-served");
const rolloutRefuses = failure === "rollout-refuses" && (name ?? "").endsWith("-rollout");
const rolloutExited = failure === "rollout-exits" && (name ?? "").endsWith("-rollout")
  && readFileSync(path.join(state, "events"), "utf8").includes("drain-pending-online-units.ts");
if (args[0] === "compose") {
  if (args.includes("config")) console.log(JSON.stringify({services:{rustfs:{environment:{RUSTFS_ACCESS_KEY:"test-access",RUSTFS_SECRET_KEY:"test-secret"}}}}));
  if (args.includes("up") && process.env.REHEARSAL_TEST_FAILURE === "dependency") process.exit(19);
} else if (args[0] === "run" && nameIndex >= 0) {
  writeFileSync(container, "running");
} else if (args[0] === "inspect") {
  console.log(failure === "exited" || existsSync(path.join(state,"exited-after-ready")) || servedRefuses || rolloutRefuses || rolloutExited ? "false" : existsSync(container) ? "true" : "false");
} else if (args[0] === "logs") {
  console.log(servedRefuses || rolloutRefuses ? "Panic: Online repair case_law_population_seed introduced by 0001_base is not complete: checkpoint pending" : failure === "exited" ? "fatal: startup refused by the database" : failure === "scheduler" ? "server listening" : JSON.stringify({message:"scheduler.started"}));
} else if (args[0] === "rm") {
  rmSync(container, {force:true});
}
`;

const fakeBun = `#!${process.execPath}
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
appendFileSync(path.join(process.env.REHEARSAL_TEST_STATE, "events"), "bun " + args.join(" ") + "\\n");
if (args.includes("assert-empty") && process.env.REHEARSAL_TEST_FAILURE === "nonempty") {
  process.exit(29);
} else if (args.some((arg) => arg.endsWith("drain-pending-online-units.ts")) && process.env.REHEARSAL_TEST_FAILURE === "drain") {
  console.log(JSON.stringify({ event: "online.pending_unit_blocked", step: { kind: "repair", name: "fixture-repair" }, type: "owner_stopped" }));
  process.exit(31);
} else if (args.includes("contend")) {
  console.log("contending: locks held");
  setInterval(() => {}, 1000);
} else if (args.includes("--pull-compose")) {
  console.log("{}");
} else if (args.includes("--build") && process.env.REHEARSAL_TEST_FAILURE === "build") {
  process.exit(23);
} else if (args[0] === "-e") {
  if (args[1].includes("Date.now")) console.log(Date.now());
  else if (args[1].includes("RUSTFS_ACCESS_KEY")) process.stdout.write("test-access");
  else if (args[1].includes("RUSTFS_SECRET_KEY")) process.stdout.write("test-secret");
} else if (args.includes("--bun")) {
  console.log("No changes detected");
} else if (args[0]?.endsWith("migration-rehearsal-writer-gap.ts")) {
  console.log("0s");
} else if (args.includes("digest")) {
  console.log("unchanged");
} else if (args.includes("ledger")) {
  const marker = path.join(process.env.REHEARSAL_TEST_STATE, "ledger-read");
  console.log(existsSync(marker) ? "0001_base\\n0002_candidate" : "0001_base");
  writeFileSync(marker, "");
} else if (args[0]?.endsWith("migration-rehearsal-startup-refusal.ts")) {
  const child = Bun.spawnSync([process.execPath, ...args], {stdout:"inherit", stderr:"inherit"});
  process.exit(child.exitCode ?? 1);
}
`;

const fakeTimeout = `#!${process.execPath}
import { appendFileSync, readFileSync } from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
appendFileSync(path.join(process.env.REHEARSAL_TEST_STATE, "events"), "timeout " + args.slice(0,3).join(" ") + "\\n");
if (args[0] !== "--foreground") process.exit(91);
let index = 1;
if (args[index].startsWith("--kill-after=")) index++;
const seconds = args[index++];
const child = Bun.spawn(args.slice(index), {stdin:"inherit", stdout:"inherit", stderr:"inherit"});
// Shorten only the boot bound in this fake; the production script owns 120s.
// A deadline case expires once readiness has probed at least once, however
// slow the runner, so the probe it asserts is never raced by the timer.
let expired = false;
const failure = process.env.REHEARSAL_TEST_FAILURE;
const events = path.join(process.env.REHEARSAL_TEST_STATE, "events");
const started = Date.now();
const expire = () => { expired = true; child.kill("SIGTERM"); };
const timer = seconds !== "120" || !["deadline", "scheduler"].includes(failure)
  ? undefined
  : failure === "scheduler"
    ? setTimeout(expire, 250)
    : setInterval(() => {
        const probed = readFileSync(events, "utf8").includes("curl\\n");
        if (probed || Date.now() - started > 10_000) expire();
      }, 50);
const status = await child.exited;
clearTimeout(timer);
clearInterval(timer);
process.exit(expired ? 124 : status);
`;

const runFake = async (failure: string, body = script) => {
  const directory = await mkdtemp(path.join(tmpdir(), "rehearsal-readiness-"));
  const bin = path.join(directory, "bin");
  const state = path.join(directory, "state");
  const runtime = path.join(directory, "runtime");
  await Promise.all([mkdir(bin), mkdir(state), mkdir(runtime)]);
  try {
    for (const [name, source] of Object.entries({
      docker: fakeDocker,
      bun: fakeBun,
      timeout: fakeTimeout,
      curl: `#!/usr/bin/env bash\nprintf 'curl\\n' >> "$REHEARSAL_TEST_STATE/events"\n[[ "$REHEARSAL_TEST_FAILURE" != after-ready ]] || touch "$REHEARSAL_TEST_STATE/exited-after-ready"\n[[ "$REHEARSAL_TEST_FAILURE" != deadline ]]\n`,
    })) {
      await Bun.write(path.join(bin, name), source);
      await chmod(path.join(bin, name), 0o700);
    }
    // Keep BASH_SOURCE resolution rooted at the actual repository, even when
    // testing an extracted function; no application or Docker code is run.
    const result = Bun.spawn(
      [
        "bash",
        "-c",
        body.replace(
          `repo_root="$(cd "$(dirname "\${BASH_SOURCE[0]}")/.." && pwd)"`,
          () => 'repo_root="$FAKE_REPOSITORY"',
        ),
      ],
      {
        env: {
          ...process.env,
          PATH: `${bin}:${process.env["PATH"] ?? ""}`,
          TMPDIR: runtime,
          REHEARSAL_TEST_STATE: state,
          REHEARSAL_TEST_FAILURE: failure,
          FAKE_REPOSITORY: path.resolve(import.meta.dir, ".."),
          DATABASE_URL: "postgres://disposable/test",
          REHEARSAL_BASE_REF: "v1.2.3",
          REHEARSAL_CI_TOOLING: path.resolve(import.meta.dir, ".."),
          GITHUB_STEP_SUMMARY: path.join(directory, "summary.md"),
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [exitCode, stdout, stderr] = await Promise.all([
      result.exited,
      new Response(result.stdout).text(),
      new Response(result.stderr).text(),
    ]);
    return {
      exitCode,
      output: stdout + stderr,
      events: await readFile(path.join(state, "events"), "utf-8"),
      state: (await readdir(state)).filter(
        (name) =>
          !["events", "exited-after-ready", "ledger-read"].includes(name),
      ),
      runtime: await readdir(runtime),
    };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

test("the upgrade follows a deploy's order: finalized migrate, the promoted release, the pending drain, the full rerun, then the candidate", async () => {
  const result = await runFake("");
  expect(result.exitCode, result.output).toBe(0);
  const events = result.events.split("\n");
  const baseBoot = events.findIndex(
    (event) =>
      event.startsWith("docker run --pull=never -d") &&
      event.includes("-base "),
  );
  const servedBoot = events.findIndex(
    (event) =>
      event.startsWith("docker run --pull=never -d") &&
      event.includes("-served "),
  );
  const rolloutBoot = events.findIndex(
    (event) =>
      event.startsWith("docker run --pull=never -d") &&
      event.includes("-rollout "),
  );
  const rolloutStop = events.findIndex(
    (event) => event.startsWith("docker stop ") && event.endsWith("-rollout"),
  );
  const candidateBoot = events.findIndex(
    (event) =>
      event.startsWith("docker run --pull=never -d") &&
      event.includes("-candidate "),
  );
  const seed = events.findIndex((event) =>
    event.includes("seed-migration-rehearsal.ts"),
  );
  const parity = events.findIndex((event) =>
    event.includes("drizzle-kit push"),
  );
  const migrateRuns = events.flatMap((event, index) =>
    event.startsWith("bun run src/db/migrate.ts") ? [{ event, index }] : [],
  );
  const drain = events.findIndex((event) =>
    event.startsWith("bun run src/scripts/drain-pending-online-units.ts"),
  );
  // The drain ends by itself, naming what it waits for, before its budget
  // kills it.
  const drainBudget = Number(
    /^timeout --foreground (\d+) bun$/u.exec(events[drain - 1] ?? "")?.[1],
  );
  const drainWithin = Number(
    /--within-seconds=(\d+)$/u.exec(events[drain] ?? "")?.[1],
  );
  expect(drainBudget - drainWithin).toBe(30);
  const [finalizedUpgrade, fullRerun] = migrateRuns;
  expect(migrateRuns).toHaveLength(2);
  expect(finalizedUpgrade?.event).toBe(
    "bun run src/db/migrate.ts --online=finalized",
  );
  expect(fullRerun?.event).toStartWith(
    "bun run src/db/migrate.ts --rehearsal-online-repair-report ",
  );
  expect(fullRerun?.event).not.toContain("--online=");
  expect(baseBoot).toBeGreaterThan(-1);
  expect(seed).toBeGreaterThan(baseBoot);
  expect(finalizedUpgrade?.index).toBeGreaterThan(seed);
  // The promoted release starts against what the deploy ran before its
  // rollout, never against the pending work drained after it.
  expect(servedBoot).toBeGreaterThan(finalizedUpgrade?.index ?? Infinity);
  expect(events[servedBoot]).toContain("stella-api:v1.2.3");
  // A deploy starts its drain once its rollout is accepted: this checkout's
  // image serves, its scheduler running the workers the drain's admission
  // waits on, under the drain's own gate settings, until the drain ends.
  expect(rolloutBoot).toBeGreaterThan(servedBoot);
  expect(events[rolloutBoot]).toContain(" stella-api-migration-rehearsal:");
  expect(events[rolloutBoot]).toContain(
    "--env DB_LOAD_GATE_EBS_SIGNAL --env DB_LOAD_GATE_BUSY_WINDOWS",
  );
  expect(drain).toBeGreaterThan(rolloutBoot);
  expect(
    events
      .slice(rolloutBoot + 1, drain)
      .some((event) => event.startsWith("docker stop ")),
  ).toBe(false);
  expect(rolloutStop).toBeGreaterThan(drain);
  // The rerun proves a fixed point, so no scheduler writes beside it.
  expect(fullRerun?.index).toBeGreaterThan(rolloutStop);
  expect(parity).toBeGreaterThan(fullRerun?.index ?? Infinity);
  expect(candidateBoot).toBeGreaterThan(parity);
  const version = readFileSync(
    new URL("../VERSION", import.meta.url),
    "utf-8",
  ).trim();
  expect(result.events).toContain(`--build-arg STELLA_VERSION=${version}`);
  expect(result.events).toContain("--volumes --remove-orphans");
  expect(result.state).toEqual([]);
  expect(result.runtime).toEqual([]);
});

test("a nonempty database is rejected before Docker work or resource allocation", async () => {
  const result = await runFake("nonempty");
  expect(result.exitCode).toBe(29);
  expect(result.events).toContain(" assert-empty");
  expect(result.events).not.toContain("docker ");
  expect(result.events).not.toContain("--pull-compose");
  expect(result.runtime).toEqual([]);
  expect(result.state).toEqual([]);
});

test("preparation failures preserve status and clean resources before any contender exists", async () => {
  for (const failure of ["dependency", "build"]) {
    const result = await runFake(failure);
    expect(result.exitCode).toBe(failure === "dependency" ? 19 : 23);
    expect(result.events).not.toContain(" contend");
    expect(result.events).toContain("--volumes --remove-orphans");
    expect(result.events).toContain(
      "docker image rm stella-api-migration-rehearsal:",
    );
    expect(result.state).toEqual([]);
    expect(result.runtime).toEqual([]);
  }
});

test("dead API containers retain startup diagnostics and cannot borrow a healthy listener", async () => {
  const result = await runFake("exited");
  expect(result.exitCode).toBe(1);
  expect(result.output).toContain("fatal: startup refused by the database");
  expect(result.output).toContain("within 120s");
  expect(result.events).not.toContain("curl\n");
  expect(result.state).toEqual([]);
  expect(result.runtime).toEqual([]);
});

test("a process that exits during a successful ready request is rejected", async () => {
  const result = await runFake("after-ready");
  expect(result.exitCode).toBe(1);
  expect(result.events).toContain("curl\n");
  expect(result.events).not.toContain("seed-migration-rehearsal.ts");
  expect(result.state).toEqual([]);
  expect(result.runtime).toEqual([]);
});

test.each(["scheduler", "deadline"])(
  "readiness enforces its owned process and boot deadline: %s",
  async (failure) => {
    const result = await runFake(failure);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("within 120s");
    expect(result.events).toContain("timeout --foreground --kill-after=5 120");
    expect(result.events).toContain("docker logs");
    if (failure === "scheduler") {
      expect(result.events).not.toContain("curl\n");
    } else {
      expect(result.events).toContain("curl\n");
    }
    expect(result.state).toEqual([]);
    expect(result.runtime).toEqual([]);
  },
);

test("a promoted release that refuses the upgraded database names its check and this checkout's migrations", async () => {
  const result = await runFake("served-refuses");
  expect(result.exitCode).toBe(1);
  expect(result.output).toContain(
    "The promoted release v1.2.3 cannot boot against the database this checkout's upgrade produced",
  );
  expect(result.output).toContain("online migration validation");
  expect(result.output).toContain(
    "Online repair case_law_population_seed introduced by 0001_base is not complete",
  );
  expect(result.output).toContain(
    "migrations this checkout applied over it: 0002_candidate",
  );
  expect(
    result.events
      .split("\n")
      .some(
        (event) =>
          event.startsWith("docker run --pull=never -d") &&
          event.includes("-candidate "),
      ),
  ).toBe(false);
  // The rollout and its drain belong after what the refusal stopped.
  expect(result.events).not.toContain("-rollout ");
  expect(result.events).not.toContain("drain-pending-online-units.ts");
  expect(result.state).toEqual([]);
  expect(result.runtime).toEqual([]);
});

test("a failed pending online drain fails the rehearsal before the full rerun and the candidate boot", async () => {
  const result = await runFake("drain");
  expect(result.exitCode).toBe(1);
  expect(result.output).toContain(
    "The pending online drain failed on a scale-shaped database",
  );
  // The drain's own account of what it set aside reaches the job log.
  expect(result.output).toContain(
    '{"event":"online.pending_unit_blocked","step":{"kind":"repair","name":"fixture-repair"},"type":"owner_stopped"}',
  );
  // The rollout it ran beside leaves its log and is removed.
  expect(result.events).toMatch(/docker logs \S+-rollout\n/u);
  expect(result.events).toMatch(/docker rm -f \S+-rollout\n/u);
  const events = result.events.split("\n");
  expect(
    events.some(
      (event) =>
        event.startsWith("docker run --pull=never -d") &&
        event.includes("-served "),
    ),
  ).toBe(true);
  expect(result.events).not.toContain("--rehearsal-online-repair-report");
  expect(
    events.some(
      (event) =>
        event.startsWith("docker run --pull=never -d") &&
        event.includes("-candidate "),
    ),
  ).toBe(false);
  expect(result.state).toEqual([]);
  expect(result.runtime).toEqual([]);
});

test("a rollout that refuses the database its deploy's migrate leaves names its check, before any drain", async () => {
  const result = await runFake("rollout-refuses");
  expect(result.exitCode).toBe(1);
  expect(result.output).toContain(
    "This checkout cannot boot against the database its deploy's migrate leaves at the rollout, before the pending online drain",
  );
  expect(result.output).toContain("online migration validation");
  expect(result.events).not.toContain("drain-pending-online-units.ts");
  expect(result.state).toEqual([]);
  expect(result.runtime).toEqual([]);
});

// The drain's units wait on workers only the rollout's scheduler runs, so a
// rollout that exits during the drain fails the rehearsal by name, not by
// the drain's budget or a fixed point it never reached.
test("a rollout that exits during the drain fails the rehearsal before the full rerun", async () => {
  const result = await runFake("rollout-exits");
  expect(result.exitCode).toBe(1);
  expect(result.output).toContain(
    "This checkout's rolled-out release exited during the pending online drain",
  );
  expect(result.events).toContain("drain-pending-online-units.ts");
  expect(result.events).not.toContain("--rehearsal-online-repair-report");
  expect(result.events).toMatch(/docker logs \S+-rollout\n/u);
  expect(result.state).toEqual([]);
  expect(result.runtime).toEqual([]);
});
