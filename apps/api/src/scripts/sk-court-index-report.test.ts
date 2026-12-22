import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { API_TEST_TIMEOUT_MS } from "@/api/tests/test-timeouts";

import { API_TEST_PRELOADS } from "../../scripts/test-preloads";

const API_ROOT = path.join(import.meta.dir, "../..");

const CHILD_TIMEOUT_MS = API_TEST_TIMEOUT_MS - 1000;

/** A strict process refuses the example values of these settings. */
const configuredSettings = () =>
  Object.fromEntries(
    [
      "S3_SECRET_ACCESS_KEY",
      "GOOGLE_GENERATIVE_AI_API_KEY",
      "BETTER_AUTH_SECRET",
      "STELLA_COLLAB_SERVICE_TOKEN",
      "GOTENBERG_PASSWORD",
    ].map((name) => [name, randomBytes(32).toString("hex")]),
  );

/** Runs the script itself; its requests are recorded and never sent. */
const runReport = async (
  directory: string,
  extra: readonly string[],
  out = "report.json",
) => {
  const child = Bun.spawn({
    cmd: [
      process.execPath,
      "--env-file=.env.example",
      "--preload",
      API_TEST_PRELOADS.recordOutboundFetch,
      "src/scripts/sk-court-index-report.ts",
      "--state",
      path.join(directory, "run.json"),
      "--out",
      path.join(directory, out),
      ...extra,
    ],
    cwd: API_ROOT,
    env: {
      PATH: process.env["PATH"],
      HOME: process.env["HOME"],
      // Without STELLA_LOCAL_DEV the process is strict and reserves in Redis.
      NODE_ENV: "development",
      ...configuredSettings(),
      // Nothing listens here, so no reservation can be granted.
      REDIS_URL: "redis://127.0.0.1:1",
    },
    timeout: CHILD_TIMEOUT_MS,
    killSignal: "SIGKILL",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return {
    output: `${stdout}\n${stderr}`,
    exitCode,
    requests: stderr
      .split("\n")
      .filter((line) => line.startsWith("outbound request: ")),
  };
};

const withDirectory = async (run: (directory: string) => Promise<void>) => {
  const directory = await mkdtemp(path.join(tmpdir(), "sk-court-index-"));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true });
  }
};

test("--walk sends nothing without a slot from the shared publisher budget", async () => {
  await withDirectory(async (directory) => {
    const { output, exitCode, requests } = await runReport(directory, [
      "--walk",
    ]);
    expect(requests, output).toEqual([]);
    expect(exitCode, output).not.toBe(0);
    // The walk got as far as asking for its first page.
    expect(output).toContain("Robots request failed");
  });
});

test("an inconsistent saved run is refused before anything is requested", async () => {
  await withDirectory(async (directory) => {
    await Bun.write(
      path.join(directory, "run.json"),
      JSON.stringify({
        status: "collecting",
        version: 1,
        total: 401,
        nextPage: 2,
        entries: [],
        unknownFields: [],
      }),
    );
    const { output, exitCode, requests } = await runReport(directory, [
      "--walk",
    ]);
    expect(exitCode, output).not.toBe(0);
    expect(requests, output).toEqual([]);
    expect(output).toContain("not a consistent saved run");
  });
});

test("one file for the run and the report is refused before anything is requested", async () => {
  await withDirectory(async (directory) => {
    const { output, exitCode, requests } = await runReport(
      directory,
      ["--walk"],
      "run.json",
    );
    expect(exitCode, output).not.toBe(0);
    expect(requests, output).toEqual([]);
    expect(output).toContain("must be different files");
  });
});
