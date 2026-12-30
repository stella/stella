import { expect, test } from "bun:test";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const run = async (cmd: string[], { cwd }: { cwd: string }) => {
  const child = Bun.spawn(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([
    child.stdout.text(),
    child.stderr.text(),
    child.exited,
  ]);
  return { stdout, stderr, exitCode };
};

// Exercise the virtual filesystem in the compiled runtime: source execution
// cannot detect module URLs being flattened by Bun's bundler.
// timeout: compiling and launching the executable needs compiler and process startup time.
test("standalone executables carry the registry snapshot", async () => {
  const directory = await mkdtemp(
    path.join(tmpdir(), "stella-bundled-assets-"),
  );
  const packageDirectory = fileURLToPath(new URL("../", import.meta.url));
  const registryModule = fileURLToPath(
    new URL("registry-refresh.ts", import.meta.url),
  );
  const resultModule = fileURLToPath(import.meta.resolve("better-result"));
  const snapshotUrl = new URL(
    "generated/registry-snapshot.json",
    import.meta.url,
  );
  const snapshot: unknown = JSON.parse(await readFile(snapshotUrl, "utf-8"));
  if (!Array.isArray(snapshot)) {
    throw new TypeError("Expected registry array");
  }
  const entrypoint = path.join(directory, "entry.ts");
  const executable = path.join(
    directory,
    process.platform === "win32" ? "assets.exe" : "assets",
  );
  try {
    await writeFile(
      entrypoint,
      `import { Result } from ${JSON.stringify(resultModule)};
import { refreshRegistryCache } from ${JSON.stringify(registryModule)};
const refreshed = await refreshRegistryCache({
  serverOrigin: "https://example.invalid",
  token: "fixture",
  env: { XDG_CACHE_HOME: process.cwd() },
  now: 0,
  force: true,
  fetchRaw: async () => Result.ok({ rawBody: JSON.stringify({ result: { tools: [] } }) }),
});
if (refreshed.status !== "refreshed") throw new TypeError("Expected refreshed registry");
process.stdout.write(JSON.stringify({ removedTools: refreshed.registry.delta.removed.length }));
`,
    );
    const build = await run(
      [
        process.execPath,
        "build",
        entrypoint,
        "--compile",
        `--outfile=${executable}`,
        "--asset",
        "src/generated/registry-snapshot.json",
        "--no-compile-autoload-dotenv",
        "--no-compile-autoload-bunfig",
      ],
      { cwd: packageDirectory },
    );
    expect(build.stderr).not.toContain("error:");
    expect(build.exitCode).toBe(0);
    const result = await run([executable], { cwd: directory });
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      removedTools: snapshot.length,
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 30_000);

// A file read from the build machine's package store is there for every test on
// that machine, so the package is compiled from a copy that is gone at launch.
// timeout: compiling and launching the executable needs compiler and process startup time.
test("standalone executables carry the pattern engine's WebAssembly", async () => {
  const directory = await mkdtemp(
    path.join(tmpdir(), "stella-bundled-engine-"),
  );
  const engine = path.join(directory, "node_modules/re2-wasm");
  const entrypoint = path.join(directory, "entry.ts");
  const executable = path.join(
    directory,
    process.platform === "win32" ? "engine.exe" : "engine",
  );
  try {
    await cp(
      path.dirname(fileURLToPath(import.meta.resolve("re2-wasm/package.json"))),
      engine,
      { recursive: true, dereference: true },
    );
    await writeFile(
      entrypoint,
      `import { RE2 } from "re2-wasm";
process.stdout.write(String(new RE2("^a+$", "u").test("aaa")));
`,
    );
    const build = await run(
      [
        process.execPath,
        "build",
        entrypoint,
        "--compile",
        `--outfile=${executable}`,
      ],
      { cwd: directory },
    );
    expect(build.stderr).not.toContain("error:");
    expect(build.exitCode).toBe(0);
    await rm(engine, { recursive: true });
    const result = await run([executable], { cwd: directory });
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe("true");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 30_000);

// A module that keeps its source folder as an absolute path reads its files from
// the build machine. The other module names in the executable are relative.
// AOT is left out: there Bun itself records the folder of an embedded asset.
// timeout: compiling the executable needs compiler startup time.
test("the standalone CLI carries no absolute path of its build machine", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "stella-build-paths-"));
  const executable = path.join(directory, "stella");
  const repository = fileURLToPath(new URL("../../../", import.meta.url));
  const engine = path.dirname(
    fileURLToPath(import.meta.resolve("re2-wasm/package.json")),
  );
  try {
    const build = await run(
      [
        process.execPath,
        "build",
        "src/cli.ts",
        "--compile",
        `--outfile=${executable}`,
      ],
      { cwd: fileURLToPath(new URL("../", import.meta.url)) },
    );
    expect(build.stderr).not.toContain("error:");
    expect(build.exitCode).toBe(0);
    const contents = await readFile(executable);
    for (const folder of [repository, engine, homedir()]) {
      // The bundle holds paths as JavaScript strings: "\\" is escaped there.
      const literal = JSON.stringify(folder).slice(1, -1);
      expect(contents.includes(literal), folder).toBe(false);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 30_000);
