import { Result } from "better-result";
import path from "node:path";

/**
 * Runs every tracked `*.tear.ts`, `*.tear.tsx`, and `*.system.ts` model across
 * all workspaces with a configurable run count and rotating daily seed for
 * soak/nightly runs.
 *
 * Usage:
 *   bun scripts/run-tear-soak.ts
 *   bun scripts/run-tear-soak.ts --runs 1000 --seed 20261212
 */

const REPO_ROOT = path.resolve(import.meta.dir, "..");

const defaultDailySeed = (): number => {
  const now = new Date();
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, "0");
  const d = String(now.getUTCDate()).padStart(2, "0");
  return Number(`${y}${m}${d}`);
};

const parsePositiveInt = (
  name: string,
  raw: string | undefined,
  fallback: number,
): number => {
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }
  const trimmed = raw.trim();
  if (!/^[1-9]\d*$/u.test(trimmed)) {
    process.stderr.write(
      `Invalid ${name}=${JSON.stringify(raw)}: expected a positive integer.\n`,
    );
    process.exit(1);
  }
  return Number.parseInt(trimmed, 10);
};

const discoverModels = (): string[] => {
  const listed = Bun.spawnSync(
    [
      "git",
      "-C",
      REPO_ROOT,
      "ls-files",
      "-z",
      "--",
      "*.tear.ts",
      "*.tear.tsx",
      "*.system.ts",
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  if (listed.exitCode !== 0) {
    process.stderr.write(
      `Failed to list Tear models: ${listed.stderr.toString()}\n`,
    );
    process.exit(1);
  }
  return listed.stdout
    .toString()
    .split("\0")
    .filter((line) => line.length > 0)
    .toSorted();
};

const packageDirFor = (repoRelativeFile: string): string => {
  const parts = repoRelativeFile.split("/");
  if (parts.length < 2) {
    return REPO_ROOT;
  }
  return path.join(REPO_ROOT, parts[0] ?? "", parts[1] ?? "");
};

const parseCliArgs = (argv: readonly string[]) => {
  let runsRaw: string | undefined;
  let seedRaw: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv.at(i);
    if (arg === "--runs") {
      runsRaw = argv.at(i + 1) ?? "";
      i += 1;
    } else if (arg?.startsWith("--runs=")) {
      runsRaw = arg.slice("--runs=".length);
    } else if (arg === "--seed") {
      seedRaw = argv.at(i + 1) ?? "";
      i += 1;
    } else if (arg?.startsWith("--seed=")) {
      seedRaw = arg.slice("--seed=".length);
    } else {
      process.stderr.write(`Unknown argument: ${String(arg)}\n`);
      process.exit(1);
    }
  }
  return {
    runs: parsePositiveInt("--runs", runsRaw, 500),
    seed: parsePositiveInt("--seed", seedRaw, defaultDailySeed()),
  };
};

const main = async () => {
  const { runs, seed } = parseCliArgs(process.argv.slice(2));
  const models = discoverModels();

  if (models.length === 0) {
    process.stderr.write("No Tear models found; failing closed.\n");
    process.exit(1);
  }

  process.stdout.write(
    `Tear soak campaign: ${models.length} model(s), --runs ${runs}, --seed ${seed}\n`,
  );

  const failures: string[] = [];

  for (const model of models) {
    const pkgDir = packageDirFor(model);
    const relFromPkg = model.split("/").slice(2).join("/");
    const isWeb = model.startsWith("apps/web/");
    const args = [
      "bun",
      ...(isWeb ? ["--env-file=.env.example"] : []),
      "--bun",
      "tear",
      "test",
      relFromPkg,
      "--seed",
      String(seed),
      "--runs",
      String(runs),
    ];

    const started = performance.now();
    const proc = Bun.spawn(args, {
      cwd: pkgDir,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    const elapsedMs = Math.round(performance.now() - started);

    if (exitCode === 0) {
      process.stdout.write(`  PASS  ${model} (${elapsedMs}ms)\n`);
    } else {
      failures.push(model);
      process.stderr.write(`  FAIL  ${model} (${elapsedMs}ms)\n`);
      if (stdout.trim().length > 0) {
        process.stderr.write(`${stdout}\n`);
      }
      if (stderr.trim().length > 0) {
        process.stderr.write(`${stderr}\n`);
      }
    }
  }

  if (failures.length > 0) {
    process.stderr.write(
      `\nTear soak failed: ${failures.length}/${models.length} model(s) failed (${failures.join(", ")})\n`,
    );
    process.exit(1);
  }
  process.stdout.write(
    `\nTear soak passed: ${models.length}/${models.length} model(s) green (--runs ${runs}, --seed ${seed}).\n`,
  );
};

const run = await Result.tryPromise(main);
if (Result.isError(run)) {
  process.stderr.write(`Tear soak crashed: ${run.error.message}\n`);
  process.exit(1);
}
