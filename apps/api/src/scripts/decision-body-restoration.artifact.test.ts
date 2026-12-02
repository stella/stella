import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { rejectionOf } from "@stll/property-testing/rejection";

import { API_TEST_TIMEOUT_MS } from "@/api/tests/test-timeouts";

const DB_GUARD = "RESTORATION_DATABASE_INITIALIZED";
const SOURCE_GUARD = "RESTORATION_SOURCE_READ";
const decoder = new TextDecoder();

// Native I/O is trapped, not the planner, reader or session implementation.
// Independent controls below prove both traps actually run.
const IO_GUARD = `import { mock } from "bun:test";
import * as fs from "node:fs/promises";
const fileSystem = { ...fs };
const originalReadFile = fs.readFile;
Object.defineProperty(Bun, "SQL", { value: class {
  constructor() { throw new TypeError("${DB_GUARD}"); }
} });
mock.module("node:fs/promises", () => ({ ...fileSystem, readFile: (value, ...args) => {
  const filename = value instanceof URL ? value.pathname : String(value);
  if (filename.endsWith(".ts")) throw new TypeError("${SOURCE_GUARD}");
  return originalReadFile(value, ...args);
} }));
`;

// timeout: Builds the real release bundle and waits for five isolated child processes to exit.
test(
  "the released planner reaches manifest refusal without sources or database initialization",
  async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), "restoration-release-artifact-"),
    );
    try {
      const runtime = path.join(directory, "runtime");
      const working = path.join(directory, "working");
      await mkdir(runtime);
      await mkdir(working);
      const source = path.join(
        import.meta.dir,
        "plan-decision-body-restoration.ts",
      );
      const build = Bun.spawnSync({
        cmd: [
          process.execPath,
          "build",
          "--no-autoload-dotenv",
          "--define",
          "__STELLA_RELEASE__=true",
          "--minify",
          "--keep-names",
          "--target",
          "bun",
          "--splitting",
          "--public-path",
          `${runtime}/`,
          "--entry-naming",
          "[name].js",
          "--chunk-naming",
          "chunk-[hash].js",
          "--outdir",
          runtime,
          source,
        ],
        env: { ...process.env, NODE_ENV: "production" },
        stdout: "pipe",
        stderr: "pipe",
        timeout: API_TEST_TIMEOUT_MS,
      });
      expect(build.exitCode, decoder.decode(build.stderr)).toBe(0);
      expect(
        (await readdir(runtime)).filter((file) => file.endsWith(".ts")),
      ).toEqual([]);
      const guard = path.join(runtime, "io-guard.mjs");
      const databaseControl = path.join(runtime, "database-control.mjs");
      const sourceControl = path.join(runtime, "source-control.mjs");
      await writeFile(guard, IO_GUARD);
      await writeFile(
        databaseControl,
        `import { SQL } from "bun"; new SQL("postgres://unused@127.0.0.1:1/unused");`,
      );
      await writeFile(
        sourceControl,
        `import { readFile } from "node:fs/promises"; await readFile(new URL("file:///never-shipped-source.ts"));`,
      );
      const environment = {
        PATH: process.env["PATH"] ?? "",
        NODE_ENV: "production",
        STELLA_VERSION: "0.9.105",
        STELLA_COMMIT_SHA: "e".repeat(40),
      };
      const run = (
        entrypoint: string,
        args: string[] = [],
        env = environment,
      ) =>
        Bun.spawnSync({
          cmd: [
            process.execPath,
            "--no-env-file",
            "--preload",
            guard,
            entrypoint,
            ...args,
          ],
          cwd: working,
          env,
          stdout: "pipe",
          stderr: "pipe",
          timeout: API_TEST_TIMEOUT_MS,
        });
      const databaseProbe = run(databaseControl);
      expect(databaseProbe.exitCode).not.toBe(0);
      expect(decoder.decode(databaseProbe.stderr)).toContain(DB_GUARD);
      const sourceProbe = run(sourceControl);
      expect(sourceProbe.exitCode).not.toBe(0);
      expect(decoder.decode(sourceProbe.stderr)).toContain(SOURCE_GUARD);

      const manifest = path.join(working, "manifest.json");
      const output = path.join(working, "receipts");
      await writeFile(manifest, "[]");
      const bundle = path.join(runtime, "plan-decision-body-restoration.js");
      const args = ["--manifest", manifest, "--out-dir", output];
      const result = run(bundle, args);
      const stderr = decoder.decode(result.stderr);
      expect(result.exitCode).not.toBe(0);
      expect(stderr).toContain("ValiError");
      expect(stderr).toContain("Invalid length");
      expect(stderr).not.toContain(DB_GUARD);
      expect(stderr).not.toContain(SOURCE_GUARD);
      expect(await rejectionOf(readdir(output))).toMatchObject({
        code: "ENOENT",
      });

      const missingStamp = run(bundle, args, {
        ...environment,
        STELLA_VERSION: "",
      });
      const missingError = decoder.decode(missingStamp.stderr);
      expect(missingStamp.exitCode).not.toBe(0);
      expect(missingError).toContain(
        "Release build stamps are missing or invalid",
      );
      expect(missingError).not.toContain(DB_GUARD);
      expect(missingError).not.toContain(SOURCE_GUARD);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
  API_TEST_TIMEOUT_MS,
);
