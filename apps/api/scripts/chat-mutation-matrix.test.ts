import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { repoRelativePath } from "@stll/portable-path";
import { scenarioTestPattern } from "@stll/scripts/src/chat-matrix-scenarios";

import { CHAT_ORACLE } from "../src/tests/helpers/chat-oracles";
import { namedOracles } from "./chat-mutation-matrix";

const API_ROOT = path.resolve(import.meta.dirname, "..");

const runCheck = async (matrix: string, ...args: string[]) => {
  const child = Bun.spawn(
    [
      process.execPath,
      path.join(import.meta.dirname, "chat-mutation-matrix.ts"),
      "--check",
      "--matrix",
      matrix,
      ...args,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, stdout, stderr };
};

const fixtureEntry = ({
  scenarioFile,
  target,
}: {
  scenarioFile: string;
  target: string;
}) => ({
  id: "fixture-target",
  behaviour: "fixture behaviour",
  fix: "fixture",
  status: "active",
  file: repoRelativePath(API_ROOT, target),
  search: "target text",
  replace: "mutated text",
  scenario: {
    file: repoRelativePath(API_ROOT, scenarioFile),
    test: "never runs",
  },
  oracle: CHAT_ORACLE.persistedTurnOutcome,
});

test("--only must select a runnable mutation", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "mutation-selection-"));
  try {
    const matrix = path.join(directory, "matrix.json");
    const fixture = fixtureEntry({ scenarioFile: matrix, target: matrix });
    writeFileSync(
      matrix,
      JSON.stringify({
        entries: [{ ...fixture, status: "retired", reason: "fixture" }],
      }),
    );
    for (const args of [[], ["unknown"], [fixture.id]]) {
      const { code, stderr } = await runCheck(matrix, "--only", ...args);
      expect(code).toBe(1);
      expect(stderr).toContain("--only requires an active mutation id");
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("data-only checking requires exactly one mutation target without executing scenarios", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "mutation-targets-"));
  try {
    const target = path.join(directory, "target.ts");
    const scenarioFile = path.join(directory, "must-not-execute.test.ts");
    writeFileSync(scenarioFile, 'throw new Error("executed");\n');
    const matrix = path.join(directory, "matrix.json");
    writeFileSync(
      matrix,
      JSON.stringify({ entries: [fixtureEntry({ scenarioFile, target })] }),
    );
    for (const { source, occurrences, exitCode } of [
      { source: "target text", occurrences: 1, exitCode: 0 },
      { source: "target moved", occurrences: 0, exitCode: 1 },
      { source: "target text target text", occurrences: 2, exitCode: 1 },
    ]) {
      writeFileSync(target, source);
      const { code, stdout, stderr } = await runCheck(matrix);
      expect(code).toBe(exitCode);
      if (occurrences === 1) {
        expect(stdout).toContain("1 entries valid");
        expect(stderr).toBe("");
      } else {
        expect(stderr).toContain(
          `fixture-target: the mutation no longer applies (${occurrences} matches`,
        );
      }
      expect(stdout + stderr).not.toContain("must-not-execute");
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("data-only checking rejects an active entry whose scenario file is gone", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "mutation-targets-"));
  try {
    const target = path.join(directory, "target.ts");
    writeFileSync(target, "target text");
    const scenarioFile = path.join(directory, "deleted.test.ts");
    const matrix = path.join(directory, "matrix.json");
    writeFileSync(
      matrix,
      JSON.stringify({ entries: [fixtureEntry({ scenarioFile, target })] }),
    );
    const { code, stderr } = await runCheck(matrix);
    expect(code).toBe(1);
    expect(stderr).toContain(
      `fixture-target: the scenario file ${repoRelativePath(API_ROOT, scenarioFile)} does not exist`,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a non-kill names each oracle the failed scenario reported, once, in order", () => {
  expect(
    namedOracles(
      [
        `{"oracle":"${CHAT_ORACLE.persistedTurnOutcome}","detail":"x"}`,
        `error: {"oracle": "${CHAT_ORACLE.clientNoErrors}"}`,
        `{"oracle":"${CHAT_ORACLE.persistedTurnOutcome}"}`,
      ].join("\n"),
    ),
  ).toEqual([CHAT_ORACLE.persistedTurnOutcome, CHAT_ORACLE.clientNoErrors]);
  expect(namedOracles("error: script exited with code 124")).toEqual([]);
});

test("a scenario filter matches its test inside a describe block or at the top level, and nothing longer", () => {
  const pattern = new RegExp(scenarioTestPattern("keeps (a) call"), "u");
  expect(pattern.test("keeps (a) call")).toBe(true);
  expect(pattern.test("a replayed provider keeps (a) call")).toBe(true);
  expect(pattern.test("outer inner keeps (a) call")).toBe(true);
  expect(pattern.test("keeps (a) call twice")).toBe(false);
  expect(pattern.test("rekeeps (a) call")).toBe(false);
});
