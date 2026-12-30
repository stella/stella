import { panic } from "better-result";
import { expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as v from "valibot";

import { DEPLOY_ENV_CONTRACT } from "../apps/api/src/deploy-env-contract";
import { buildImportGraph } from "./api-test-impact";
import {
  type Base,
  BASE_VARIABLE,
  CHOOSE_DEADLINE_MS,
  chooseBase,
  CONFIRM_DEADLINE_MS,
  confirmBase,
  parseReadiness,
  parseStableTags,
  PRODUCTION_READY_URL,
  PRODUCTION_REPOSITORY,
  type Reading,
  readServed,
  RELEASE_RECORD,
  type Served,
} from "./migration-rehearsal-base";

const NOW = Date.parse("2026-01-10T12:00:00Z");
const OLD = "a".repeat(40);
const SERVED = "b".repeat(40);
const UNTAGGED = "c".repeat(40);
const TAGS = new Map([
  ["v1.2.3", OLD],
  ["v1.2.4", SERVED],
]);

const ready = (body: Record<string, unknown> = {}) =>
  JSON.stringify({
    status: "ok",
    deployEnvironment: "production",
    commit: SERVED,
    ...body,
  });
const commit = (value: string): Reading => ({ type: "commit", commit: value });
const down: Reading = { type: "unusable", reason: "curl: (28) timed out" };

/** Answers in order, the last one for good, on a clock only `wait` moves. */
const serving = async (
  answers: readonly Reading[],
  deadlineMs = CHOOSE_DEADLINE_MS,
) => {
  let clock = NOW;
  let reads = 0;
  const served = await readServed({
    read: () => {
      const answer = answers.at(Math.min(reads, answers.length - 1)) ?? down;
      reads += 1;
      return answer;
    },
    wait: async (ms) => {
      clock += ms;
      await Promise.resolve();
    },
    now: () => clock,
    deadlineMs,
  });
  return { served, reads, waitedMs: clock - NOW };
};

const choosing = async (
  served: Served,
  options: {
    override?: string;
    repository?: string;
    tags?: ReadonlyMap<string, string> | null;
  } = {},
) => {
  let asked = 0;
  const { tags = TAGS } = options;
  const choice = await chooseBase({
    repository: options.repository ?? PRODUCTION_REPOSITORY,
    override: options.override ?? "",
    now: () => NOW,
    readRecord: () => ({
      "v1.2.2": "2026-01-01T00:00:00Z",
      "v1.2.3": "2026-01-02T00:00:00Z",
    }),
    readServed: async () => {
      asked += 1;
      return await Promise.resolve(served);
    },
    listTags: () => tags,
  });
  return { choice, asked };
};

test("only a ready production answer that names a full commit is usable", () => {
  expect(parseReadiness(ready())).toEqual(commit(SERVED));
  for (const [text, reason] of [
    ["<html>", "not JSON"],
    ["null", "an unnamed environment"],
    [ready({ deployEnvironment: "staging" }), "from staging"],
    [ready({ deployEnvironment: undefined }), "an unnamed environment"],
    [ready({ status: "degraded" }), "not ready"],
    [ready({ commit: "b".repeat(7) }), "no full commit"],
  ] as const) {
    const reading = parseReadiness(text);
    expect(reading.type, text).toBe("unusable");
    expect(JSON.stringify(reading), text).toContain(reason);
  }
  // The field this reads is the one the deployment contract reports.
  expect(
    DEPLOY_ENV_CONTRACT.map(({ readinessField }) => readinessField),
  ).toContain("deployEnvironment");
});

test("the served release is what two reads in a row agree on", async () => {
  expect(await serving([commit(SERVED)])).toMatchObject({
    served: commit(SERVED),
    reads: 2,
  });
  // A rollout that ends: the old release answers once more in between.
  expect(
    await serving([commit(OLD), commit(SERVED), commit(OLD), commit(SERVED)]),
  ).toMatchObject({ served: commit(SERVED), reads: 5 });
  // A failed read between two equal ones does not count as agreement.
  expect(
    await serving([commit(SERVED), down, commit(SERVED), commit(SERVED)]),
  ).toMatchObject({ served: commit(SERVED), reads: 4 });

  const failing = await serving([down]);
  expect(failing.served).toEqual(down);
  expect(failing.waitedMs).toBeLessThanOrEqual(CHOOSE_DEADLINE_MS);
  expect((await serving([commit(SERVED), down])).served.type).toBe("unusable");

  const alternating = Array.from({ length: 100 }, (_, index) =>
    commit(index % 2 === 0 ? OLD : SERVED),
  );
  const moving = await serving(alternating, CONFIRM_DEADLINE_MS);
  expect(moving.served).toEqual({ type: "moving", commits: [OLD, SERVED] });
  expect(moving.waitedMs).toBeLessThanOrEqual(CONFIRM_DEADLINE_MS);
});

test("the listing yields the commit of each stable tag", () => {
  expect([
    ...parseStableTags(
      [
        `${"1".repeat(40)}\trefs/tags/v1.2.3`,
        `${OLD}\trefs/tags/v1.2.3^{}`,
        `${SERVED}\trefs/tags/v1.2.4`,
        `${SERVED}\trefs/tags/v1.2.4-rc.1`,
        "",
      ].join("\n"),
    ),
  ]).toEqual([...TAGS]);
});

test("the base is the release production serves, also after a rollback", async () => {
  expect((await choosing(commit(SERVED))).choice).toMatchObject({
    type: "base",
    base: { ref: "v1.2.4", commit: SERVED, source: "production" },
  });
  // Production went back to the older release; v1.2.4 stays published.
  expect((await choosing(commit(OLD))).choice).toMatchObject({
    type: "base",
    base: { ref: "v1.2.3", commit: OLD, source: "production" },
  });
  // The variable never outranks an answer.
  expect(
    (
      await choosing(commit(SERVED), {
        override: "v1.2.3 until 2026-01-10T18:00:00Z",
      })
    ).choice,
  ).toMatchObject({ base: { ref: "v1.2.4", source: "production" } });
});

test("without one certain release the rehearsal does not start", async () => {
  const moving: Served = { type: "moving", commits: [OLD, SERVED] };
  const valid = "v1.2.3 until 2026-01-10T18:00:00Z";
  for (const [served, options, reason] of [
    [down, {}, `${BASE_VARIABLE} is not set`],
    [commit(UNTAGGED), {}, "no stable release tag names"],
    [
      commit(SERVED),
      { tags: new Map([...TAGS, ["v1.2.5", SERVED]]) },
      "v1.2.4 and v1.2.5",
    ],
    [commit(SERVED), { tags: null }, "tags cannot be listed"],
    // Production does answer: it is mid-rollout, so the variable cannot help.
    [moving, { override: valid }, "a rollout is under way"],
  ] as const) {
    const { choice } = await choosing(served, options);
    expect(choice.type, reason).toBe("refused");
    expect(JSON.stringify(choice), reason).toContain(reason);
  }
});

test("the variable stands in for a missing answer for at most a day", async () => {
  for (const served of [down, commit(UNTAGGED)]) {
    const { choice } = await choosing(served, {
      override: "v1.2.3 until 2026-01-11T12:00:00Z",
    });
    expect(choice).toMatchObject({
      type: "base",
      base: { ref: "v1.2.3", commit: OLD, source: "variable" },
    });
    expect(JSON.stringify(choice)).toContain("no usable answer");
  }
  for (const [override, reason] of [
    ["v1.2.3 until 2026-01-10T12:00:00Z", "expired"],
    ["v1.2.3 until 2026-01-11T12:00:01Z", "more than 24 hours ahead"],
    ["v9.9.9 until 2026-01-10T18:00:00Z", "no release tag"],
    ["v1.2.3-rc.1 until 2026-01-10T18:00:00Z", "must read"],
    ["v1.2.3 until 2026-02-30T18:00:00Z", "must read"],
    ["v1.2.3 until 2026-01-10", "must read"],
    ["v1.2.3", "must read"],
  ] as const) {
    const { choice } = await choosing(down, { override });
    expect(choice.type, override).toBe("refused");
    expect(JSON.stringify(choice), override).toContain(reason);
  }
});

test("another repository reads the release record and asks nobody", async () => {
  for (const repository of ["someone/fork", ""]) {
    const { choice, asked } = await choosing(commit(SERVED), { repository });
    expect(choice).toMatchObject({
      type: "base",
      base: { ref: "v1.2.3", commit: "", source: "record" },
    });
    expect(JSON.stringify(choice)).toContain("production was not asked");
    expect(asked).toBe(0);
  }
});

test("a change after the start warns, and refuses a release candidate", async () => {
  const production: Base = {
    ref: "v1.2.3",
    commit: OLD,
    source: "production",
  };
  const variable: Base = { ...production, source: "variable" };
  const moving: Served = { type: "moving", commits: [OLD, SERVED] };
  for (const [base, served, pullRequest, candidate] of [
    [production, commit(OLD), "same", "same"],
    [production, commit(SERVED), "warning", "refused"],
    [production, moving, "warning", "refused"],
    [production, down, "warning", "refused"],
    [variable, commit(OLD), "same", "same"],
    [variable, commit(SERVED), "warning", "refused"],
    [variable, down, "warning", "warning"],
  ] as const) {
    for (const [releaseCandidate, type] of [
      [false, pullRequest],
      [true, candidate],
    ] as const) {
      expect(
        (
          await confirmBase({
            base,
            releaseCandidate,
            readServed: async () => await Promise.resolve(served),
          })
        ).type,
        `${base.source} ${served.type} ${String(releaseCandidate)}`,
      ).toBe(type);
    }
  }
  const { type } = await confirmBase({
    base: { ref: "v1.2.3", commit: "", source: "record" },
    releaseCandidate: true,
    readServed: () => panic("asked production"),
  });
  expect(type).toBe("same");
});

test("only a release candidate waits out a short outage at the end", async () => {
  const base: Base = { ref: "v1.2.3", commit: OLD, source: "production" };
  // Nine failed reads: a minute and a half without an answer.
  const outage = [...Array.from({ length: 9 }, () => down), commit(OLD)];
  for (const [releaseCandidate, type] of [
    [true, "same"],
    [false, "warning"],
  ] as const) {
    const confirmation = await confirmBase({
      base,
      releaseCandidate,
      readServed: async (deadlineMs) =>
        (await serving(outage, deadlineMs)).served,
    });
    expect(confirmation.type).toBe(type);
  }
  // With the variable nobody read production at all: a person has to.
  const { type, message } = await confirmBase({
    base: { ...base, source: "variable" },
    releaseCandidate: true,
    readServed: async (deadlineMs) =>
      (await serving([down], deadlineMs)).served,
  });
  expect(type).toBe("warning");
  expect(message).toContain(
    "Deploy must compare the base with the served release by hand before promoting",
  );
});

const root = path.resolve(import.meta.dir, "..");

/** The script as the workflow runs it, with stand-ins for curl and git. */
const runScript = async (
  command: string,
  env: Record<string, string>,
  curl: string,
) => {
  const directory = mkdtempSync(path.join(tmpdir(), "rehearsal-base-"));
  try {
    const bin = path.join(directory, "bin");
    mkdirSync(bin);
    for (const [name, body] of [
      ["curl", curl],
      ["git", `printf '%s\\trefs/tags/v1.2.4\\n' ${SERVED}`],
      ["sleep", "exit 0"],
    ] as const) {
      const file = path.join(bin, name);
      writeFileSync(
        file,
        `#!/bin/sh\necho "${name} $*" >>"${directory}/calls"\n${body}\n`,
      );
      chmodSync(file, 0o755);
    }
    // The pause between two reads is real time; here only its length counts.
    const preload = path.join(directory, "no-pause.ts");
    writeFileSync(
      preload,
      `import { appendFileSync } from "node:fs";
Bun.sleep = async (ms) => appendFileSync(${JSON.stringify(path.join(directory, "calls"))}, "pause " + ms + "\\n");
`,
    );
    const run = Bun.spawn(
      [
        process.execPath,
        "--preload",
        preload,
        "scripts/migration-rehearsal-base.ts",
        command,
      ],
      {
        cwd: root,
        env: {
          PATH: `${bin}:${process.env["PATH"] ?? ""}`,
          HOME: process.env["HOME"] ?? "",
          GITHUB_OUTPUT: path.join(directory, "output"),
          GITHUB_STEP_SUMMARY: path.join(directory, "summary"),
          ...env,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [exitCode, stdout, stderr] = await Promise.all([
      run.exited,
      new Response(run.stdout).text(),
      new Response(run.stderr).text(),
    ]);
    const read = (name: string) => {
      const file = path.join(directory, name);
      return existsSync(file) ? readFileSync(file, "utf-8") : "";
    };
    return {
      exitCode,
      stdout,
      stderr,
      calls: read("calls"),
      output: read("output"),
      summary: read("summary"),
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};

test("the workflow step asks production twice and hands on its release", async () => {
  const run = await runScript(
    "choose",
    { GITHUB_REPOSITORY: PRODUCTION_REPOSITORY },
    `printf '%s' '${ready()}'`,
  );
  expect(run.exitCode, run.stderr).toBe(0);
  expect(run.output).toBe(`ref=v1.2.4\ncommit=${SERVED}\nsource=production\n`);
  expect(run.summary).toContain("Migration rehearsal base: v1.2.4");
  const asked = run.calls
    .split("\n")
    .filter((line) => line.startsWith("curl "));
  expect(asked).toHaveLength(2);
  expect(run.calls).toContain("pause 10000\n");
  for (const line of asked) {
    expect(line).toContain("--max-time 10");
    expect(line.endsWith(PRODUCTION_READY_URL)).toBe(true);
  }
});

test("the workflow step elsewhere uses the committed record without a network call", async () => {
  const run = await runScript(
    "choose",
    { GITHUB_REPOSITORY: "someone/fork" },
    "exit 97",
  );
  expect(run.exitCode, run.stderr).toBe(0);
  expect(run.calls).toBe("");
  expect(run.output).toMatch(/^ref=v\d+\.\d+\.\d+\ncommit=\nsource=record\n$/u);
  expect(run.summary).toContain("production was not asked");

  const unknown = await runScript("confirm", { REHEARSED_REF: "main" }, "");
  expect(unknown.exitCode).toBe(1);
  expect(unknown.calls).toBe("");
});

test("the rehearsal job asks in a step of its own and passes the release candidate on", () => {
  const steps = v.array(
    v.looseObject({
      name: v.optional(v.string()),
      run: v.optional(v.string()),
      env: v.optional(v.record(v.string(), v.unknown())),
    }),
  );
  const workflow = v.parse(
    v.object({
      jobs: v.object({
        "migration-upgrade-rehearsal": v.looseObject({ steps }),
      }),
    }),
    Bun.YAML.parse(
      readFileSync(path.join(root, ".github/workflows/ci.yml"), "utf-8"),
    ),
  );
  const job = workflow.jobs["migration-upgrade-rehearsal"].steps;
  const step = (name: string) => {
    const index = job.findIndex((candidate) => candidate.name === name);
    expect(index, name).toBeGreaterThanOrEqual(0);
    return { index, ...job[index] };
  };
  const chosen = step("Resolve the release production serves");
  const rehearsal = step(
    "Rehearse the upgrade from the promoted release at scale",
  );
  const confirmed = step(
    "Confirm production still serves the rehearsed release",
  );
  const script = "bun .workflow-tooling/scripts/migration-rehearsal-base.ts";
  expect(chosen.run).toBe(`${script} choose`);
  // The step holds no credential, only the variable.
  expect(chosen.env).toEqual({
    [BASE_VARIABLE]: `\${{ vars.${BASE_VARIABLE} }}`,
  });
  expect(rehearsal.env?.["REHEARSAL_BASE_REF"]).toBe(
    `\${{ steps.base.outputs.ref }}`,
  );
  expect(confirmed.run).toBe(`${script} confirm`);
  expect(confirmed.env).toEqual({
    REHEARSED_REF: `\${{ steps.base.outputs.ref }}`,
    REHEARSED_COMMIT: `\${{ steps.base.outputs.commit }}`,
    REHEARSED_SOURCE: `\${{ steps.base.outputs.source }}`,
    RELEASE_CANDIDATE: `\${{ inputs.release_candidate == true }}`,
  });
  expect(chosen.index).toBeLessThan(rehearsal.index);
  expect(rehearsal.index).toBeLessThan(confirmed.index);
  // The record's path is the one the other readers name.
  expect(existsSync(path.join(root, RELEASE_RECORD))).toBe(true);
});

test("the checks that read the release record never ask production", () => {
  // The record runs one release behind, and the finalize check relies on that:
  // it does not look at the finished online drain, so it must not learn of a
  // release at the moment production starts to serve it.
  for (const reader of [
    "scripts/check-online-migration-lifecycle.ts",
    "scripts/migration-index-readers.ts",
    "scripts/resolve-promoted-release.ts",
  ]) {
    const graph = buildImportGraph(root, [reader]);
    expect([...graph.failed], reader).toEqual([]);
    const closure = [...graph.closure(reader)];
    expect(closure, reader).toContain("scripts/promoted-release-policy.ts");
    expect(closure, reader).not.toContain(
      "scripts/migration-rehearsal-base.ts",
    );
  }
});
