import { panic } from "better-result";
import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { statSync, utimesSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { rejectionOf } from "@stll/property-testing/rejection";

import {
  CAPABILITY_CACHE_EXCLUSIONS,
  CAPABILITY_RUNTIME_INPUTS,
} from "./generated-files";
import { withGeneratedOutputCache } from "./generated-output-cache";
import { withGenerationLock } from "./generation-lock";

test("a fresh generated-output run keeps status messages off stdout", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "generated-cache-output-"));
  const runner = path.join(root, "run.ts");
  const cacheModule = pathToFileURL(
    path.join(import.meta.dirname, "generated-output-cache.ts"),
  ).href;
  await writeFile(path.join(root, "input.txt"), "value");
  await writeFile(
    runner,
    `import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { withGeneratedOutputCache } from ${JSON.stringify(cacheModule)};

const root = ${JSON.stringify(root)};
const output = path.join(root, "generated/value.txt");
await withGeneratedOutputCache({
  root,
  name: "fixture",
  environment: "test",
  inputs: ["input.txt"],
  outputs: ["generated/*.txt"],
  generate: async () => {
    await mkdir(path.dirname(output), { recursive: true });
    await writeFile(output, await readFile(path.join(root, "input.txt")));
  },
});
`,
  );

  try {
    const child = Bun.spawn([process.execPath, runner], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(exitCode).toBe(0);
    expect(stdout).toBe("");
    expect(stderr).toMatch(/^fixture: generated in \d+ ms\n$/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("generation restores exact outputs and invalidates on source changes", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "generated-cache-"));
  let generations = 0;
  const output = path.join(root, "generated/value.txt");
  const generate = async () => {
    generations += 1;
    await mkdir(path.dirname(output), { recursive: true });
    await writeFile(output, await readFile(path.join(root, "input.txt")));
  };
  const run = async () =>
    withGeneratedOutputCache({
      root,
      name: "fixture",
      environment: "test",
      inputs: ["input.txt"],
      outputs: ["generated/*.txt"],
      generate,
    });
  try {
    await writeFile(path.join(root, "input.txt"), "first");
    await run();
    await writeFile(output, "edited");
    await run();
    expect(await readFile(output, "utf-8")).toBe("first");
    expect(generations).toBe(1);
    await rm(output);
    await run();
    expect(await readFile(output, "utf-8")).toBe("first");
    expect(generations).toBe(1);
    await writeFile(path.join(root, "input.txt"), "second");
    await run();
    expect(await readFile(output, "utf-8")).toBe("second");
    expect(generations).toBe(2);
    await writeFile(path.join(root, "generated/obsolete.txt"), "obsolete");
    await writeFile(path.join(root, "input.txt"), "first");
    await run();
    expect(await readFile(output, "utf-8")).toBe("first");
    expect(
      await Bun.file(path.join(root, "generated/obsolete.txt")).exists(),
    ).toBe(false);
    expect(generations).toBe(2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("capability caches ignore test modules in sources and API scripts", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "capability-cache-"));
  let runs = 0;
  const run = async () =>
    withGeneratedOutputCache({
      root,
      name: "capability-runtime",
      environment: "test",
      inputs: [...CAPABILITY_RUNTIME_INPUTS, ...CAPABILITY_CACHE_EXCLUSIONS],
      outputs: ["result.txt"],
      generate: async () => {
        runs += 1;
        await writeFile(path.join(root, "result.txt"), String(runs));
      },
    });
  const put = async (file: string) => {
    const target = path.join(root, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, "source");
  };
  try {
    await run();
    for (const file of [
      "apps/api/scripts/example.test.ts",
      "apps/api/scripts/lib/example.test.tsx",
      "apps/api/src/handlers/example.test.ts",
      "apps/api/src/example.test.tsx",
      "packages/ui/src/components/example.test.tsx",
      "packages/cli/src/example.test.ts",
      "packages/cli/src/generated/route-map.ts",
      "packages/cli/src/generated/tool-annotations.ts",
    ]) {
      await put(file);
    }
    await run();
    expect(runs).toBe(1);
    for (const file of [
      "apps/api/scripts/lib/example.ts",
      "apps/api/scripts/example.spec.ts",
      "apps/api/src/tests/setup-env.ts",
      "apps/api/src/handlers/example.spec.ts",
      "apps/api/src/handlers/example.ts",
      "packages/ui/src/components/example.tsx",
      "packages/api-contract/assets/example.test.ts",
      "bun.lock",
    ]) {
      const before = runs;
      await put(file);
      await run();
      expect(runs, file).toBe(before + 1);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("failed generation never becomes a cache hit", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "generated-cache-failure-"));
  let attempts = 0;
  try {
    const output = path.join(root, "generated/value.txt");
    await writeFile(path.join(root, "input.txt"), "successful");
    await withGeneratedOutputCache({
      root,
      name: "fixture",
      environment: "test",
      inputs: ["input.txt"],
      outputs: ["generated/*.txt"],
      generate: async () => {
        await mkdir(path.dirname(output), { recursive: true });
        await writeFile(output, "successful");
      },
    });
    const cacheRoot = path.join(root, ".cache/generated-output/fixture");
    const successfulIdentity = (await readdir(cacheRoot)).find((entry) =>
      /^[a-f0-9]{64}$/u.test(entry),
    );
    if (successfulIdentity === undefined) {
      panic("Missing successful cache identity");
    }
    await writeFile(path.join(root, "input.txt"), "failed");
    const run = async () =>
      withGeneratedOutputCache({
        root,
        name: "fixture",
        environment: "test",
        inputs: ["input.txt"],
        outputs: ["generated/*.txt"],
        generate: async () => {
          attempts += 1;
          await mkdir(path.dirname(output), { recursive: true });
          await writeFile(output, "partial");
          panic("Fixture generation failed");
        },
      });
    expect(await rejectionOf(run())).toMatchObject({
      message: "Generation failed: fixture",
    });
    expect(await rejectionOf(run())).toMatchObject({
      message: "Generation failed: fixture",
    });
    expect(attempts).toBe(2);
    expect(await readdir(cacheRoot)).toEqual([successfulIdentity]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("retains the current and most recently used successful identities", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "generated-cache-prune-"));
  const output = path.join(root, "generated/value.txt");
  const cacheRoot = path.join(root, ".cache/generated-output/fixture");
  const run = async () =>
    withGeneratedOutputCache({
      root,
      name: "fixture",
      environment: "test",
      inputs: ["input.txt"],
      outputs: ["generated/*.txt"],
      generate: async () => {
        await mkdir(path.dirname(output), { recursive: true });
        await writeFile(output, await readFile(path.join(root, "input.txt")));
      },
    });
  const identityFor = async (value: string) => {
    const entries = await readdir(cacheRoot);
    for (const entry of entries.filter((name) =>
      /^[a-f0-9]{64}$/u.test(name),
    )) {
      if (
        (await readFile(
          path.join(cacheRoot, entry, "generated/value.txt"),
          "utf-8",
        )) === value
      ) {
        return entry;
      }
    }
    throw new TypeError(`No cache identity contains ${value}`);
  };
  try {
    await writeFile(path.join(root, "input.txt"), "first");
    await run();
    const first = await identityFor("first");
    await writeFile(path.join(root, "input.txt"), "second");
    await run();
    const second = await identityFor("second");

    // Pin old timestamps so the hit itself must make `first` recent.
    const old = new Date(1000);
    const older = new Date(2000);
    utimesSync(path.join(cacheRoot, first, "manifest.json"), old, old);
    utimesSync(path.join(cacheRoot, second, "manifest.json"), older, older);
    await writeFile(path.join(root, "input.txt"), "first");
    await run();

    const incomplete = "f".repeat(64);
    await mkdir(path.join(cacheRoot, incomplete), { recursive: true });
    await writeFile(path.join(cacheRoot, incomplete, "partial.txt"), "partial");

    await writeFile(path.join(root, "input.txt"), "third");
    await run();
    const third = await identityFor("third");
    expect(new Set(await readdir(cacheRoot))).toEqual(new Set([first, third]));
    expect(third).not.toBe(second);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

const besideFixture = async () => {
  const root = await mkdtemp(path.join(tmpdir(), "generated-beside-"));
  const at = (file: string) => path.join(root, file);
  const record = "app/.cache/record.json";
  const seen: { value: string | undefined; old: boolean }[] = [];
  const text = async (file: string) =>
    (await Bun.file(at(file)).exists())
      ? await readFile(at(file), "utf-8")
      : undefined;
  const run = async () =>
    withGeneratedOutputCache({
      root,
      name: "fixture",
      environment: "test",
      inputs: ["input.txt"],
      outputs: ["generated/**/*.txt"],
      record,
      generateInto: async (outputRoot) => {
        const value = (await text("input.txt")) ?? panic("Missing input");
        // What another process reads while the new files are being made.
        seen.push({
          value: await text("generated/index.txt"),
          old: await Bun.file(at("generated/parts/old.txt")).exists(),
        });
        const parts = path.join(outputRoot, "generated/parts");
        await mkdir(parts, { recursive: true });
        await writeFile(path.join(parts, "same.txt"), "same");
        await writeFile(path.join(parts, `${value}.txt`), value);
        await writeFile(path.join(outputRoot, "generated/index.txt"), value);
      },
    });
  // What a restore by the task runner leaves: outputs and record, no store.
  const forgetStore = async () =>
    rm(at(".cache"), { recursive: true, force: true });
  const inode = (file: string) => statSync(at(file)).ino;
  await writeFile(at("input.txt"), "old");
  await run();
  return { at, forgetStore, inode, record, root, run, seen, text };
};

test("current outputs stay readable until new ones replace what differs", async () => {
  const { at, forgetStore, inode, root, run, seen, text } =
    await besideFixture();
  try {
    const same = inode("generated/parts/same.txt");
    await writeFile(at("input.txt"), "new");
    await forgetStore();
    await run();
    expect(seen).toEqual([
      { value: undefined, old: false },
      { value: "old", old: true },
    ]);
    expect(await text("generated/index.txt")).toBe("new");
    expect((await readdir(at("generated/parts"))).toSorted()).toEqual([
      "new.txt",
      "same.txt",
    ]);
    expect(inode("generated/parts/same.txt")).toBe(same);
    expect(await readdir(at(".cache/generated-output/fixture"))).toHaveLength(
      1,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("generation in place applies only while an expected output is absent", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "generated-absent-"));
  const at = (file: string) => path.join(root, file);
  const ways: string[] = [];
  const write = async (outputRoot: string) => {
    await mkdir(path.join(outputRoot, "generated"), { recursive: true });
    for (const file of ["one.txt", "two.txt"]) {
      await writeFile(path.join(outputRoot, "generated", file), file);
    }
  };
  const run = async () =>
    withGeneratedOutputCache({
      root,
      name: "fixture",
      environment: "test",
      inputs: ["input.txt"],
      outputs: ["generated/*.txt"],
      generateInto: async (outputRoot) => {
        ways.push("beside");
        await write(outputRoot);
      },
      whenAbsent: {
        files: ["generated/one.txt", "generated/two.txt"],
        generate: async () => {
          ways.push("in place");
          await write(root);
        },
      },
    });
  try {
    for (const input of ["first", "second", "third"]) {
      await writeFile(at("input.txt"), input);
      if (input === "third") {
        await rm(at("generated/two.txt"));
      }
      await run();
      expect((await readdir(at("generated"))).toSorted()).toEqual([
        "one.txt",
        "two.txt",
      ]);
    }
    expect(ways).toEqual(["in place", "beside", "in place"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a restored record keeps its outputs without generating or writing", async () => {
  const { forgetStore, inode, record, root, run, seen } = await besideFixture();
  try {
    const files = ["generated/index.txt", "generated/parts/old.txt", record];
    const before = files.map(inode);
    await forgetStore();
    await run();
    expect(seen).toHaveLength(1);
    expect(files.map(inode)).toEqual(before);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a record never keeps outputs that differ from what it names", async () => {
  const { at, forgetStore, record, root, run, seen, text } =
    await besideFixture();
  const good = (await text(record)) ?? panic("Missing record");
  const changes: Record<string, () => Promise<void>> = {
    "a changed output": async () =>
      writeFile(at("generated/parts/same.txt"), "edited"),
    "a missing output": async () => rm(at("generated/index.txt")),
    "an extra output": async () =>
      writeFile(at("generated/parts/extra.txt"), "extra"),
    "a record of other inputs": async () =>
      writeFile(
        at(record),
        JSON.stringify({ ...JSON.parse(good), identity: "f".repeat(64) }),
      ),
    "an unreadable record": async () => writeFile(at(record), "{"),
    "no record": async () => rm(at(record)),
  };
  try {
    for (const [name, change] of Object.entries(changes)) {
      const runs = seen.length;
      await forgetStore();
      await change();
      await run();
      expect(seen.length, name).toBe(runs + 1);
      expect(await text("generated/index.txt"), name).toBe("old");
      expect(await text("generated/parts/same.txt"), name).toBe("same");
      expect((await readdir(at("generated/parts"))).toSorted(), name).toEqual([
        "old.txt",
        "same.txt",
      ]);
      expect(await text(record), name).toBe(good);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("excluded inputs may change during generation while sources may not", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "generated-cache-"));
  const run = async (generate: () => Promise<void>) =>
    withGeneratedOutputCache({
      root,
      name: "fixture",
      environment: "test",
      inputs: ["packages/**", "!packages/**/dist/**"],
      outputs: ["generated/*.txt"],
      generate,
    });
  const writeOutput = async () => {
    await mkdir(path.join(root, "generated"), { recursive: true });
    await writeFile(path.join(root, "generated/value.txt"), "value");
  };
  try {
    await mkdir(path.join(root, "packages/a/src"), { recursive: true });
    await mkdir(path.join(root, "packages/b/dist"), { recursive: true });
    await writeFile(path.join(root, "packages/a/src/index.ts"), "source");
    // Another package's build output appears mid-generation: not a source.
    await run(async () => {
      await writeFile(path.join(root, "packages/b/dist/index.js"), "built");
      await writeOutput();
    });
    expect(
      await readFile(path.join(root, "generated/value.txt"), "utf-8"),
    ).toBe("value");
    // A source changing mid-generation still refuses the result.
    await writeFile(path.join(root, "packages/a/src/index.ts"), "changed");
    const rejected = await rejectionOf(
      run(async () => {
        await writeFile(path.join(root, "packages/a/src/index.ts"), "again");
        await writeOutput();
      }),
    );
    expect(rejected).toMatchObject({ message: "Generation failed: fixture" });
    expect(Bun.inspect(rejected)).toContain(
      "Generator fixture changed its source inputs",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("git-ignored build output written during generation is not a source", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "generated-cache-git-"));
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
    });
    if (result.exitCode !== 0) {
      panic(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
    }
  };
  const run = async (generate: () => Promise<void>) =>
    withGeneratedOutputCache({
      root,
      name: "fixture",
      environment: "test",
      inputs: ["packages/**"],
      outputs: ["generated/*.txt"],
      generate,
    });
  const writeOutput = async () => {
    await mkdir(path.join(root, "generated"), { recursive: true });
    await writeFile(path.join(root, "generated/value.txt"), "value");
  };
  try {
    git("init", "--quiet");
    // An embedded repository recorded as a gitlink, as a submodule is: its
    // files are under the input globs but are not paths of this repository.
    await mkdir(path.join(root, "packages/content"), { recursive: true });
    await writeFile(path.join(root, "packages/content/CODEOWNERS"), "owners");
    const inner = (...args: string[]) => {
      const result = Bun.spawnSync(["git", ...args], {
        cwd: path.join(root, "packages/content"),
        stdout: "pipe",
        stderr: "pipe",
      });
      if (result.exitCode !== 0) {
        panic(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
      }
    };
    inner("init", "--quiet");
    inner("add", "CODEOWNERS");
    inner(
      "-c",
      "user.name=fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "--quiet",
      "-m",
      "content",
    );
    git("add", "packages/content");
    await mkdir(path.join(root, "packages/a/src"), { recursive: true });
    await mkdir(path.join(root, "packages/engine/target/debug"), {
      recursive: true,
    });
    await writeFile(path.join(root, "packages/a/src/index.ts"), "source");
    await writeFile(
      path.join(root, "packages/engine/.gitignore"),
      "/target/\n",
    );
    await writeFile(
      path.join(root, "packages/engine/target/debug/stale.o"),
      "before",
    );
    // A concurrent compile rewrites and adds ignored build output while the
    // generator runs, as a Rust test does in its target directory.
    await run(async () => {
      await writeFile(
        path.join(root, "packages/engine/target/debug/stale.o"),
        "after",
      );
      await writeFile(
        path.join(root, "packages/engine/target/debug/new.o"),
        "built",
      );
      await writeOutput();
    });
    expect(
      await readFile(path.join(root, "generated/value.txt"), "utf-8"),
    ).toBe("value");
    // A source that is not ignored still refuses the result when it changes.
    await writeFile(path.join(root, "packages/a/src/index.ts"), "changed");
    const rejected = await rejectionOf(
      run(async () => {
        await writeFile(path.join(root, "packages/a/src/index.ts"), "again");
        await writeOutput();
      }),
    );
    expect(rejected).toMatchObject({ message: "Generation failed: fixture" });
    expect(Bun.inspect(rejected)).toContain(
      "Generator fixture changed its source inputs",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("atomic siblings inherit only their generated destination's exclusion", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "generated-cache-atomic-"));
  const source = path.join(root, "packages/source.ts");
  const output = path.join(root, "generated/value.txt");
  const temporary = path.join(root, `packages/derived.ts.${randomUUID()}.tmp`);
  const sourceTemporary = `${source}.${randomUUID()}.tmp`;
  let generations = 0;
  const run = async (duringGeneration: () => Promise<void>) =>
    withGeneratedOutputCache({
      root,
      name: "fixture",
      environment: "test",
      inputs: ["packages/**", "!packages/derived.ts"],
      outputs: ["generated/*.txt"],
      generate: async () => {
        generations += 1;
        await duringGeneration();
        await mkdir(path.dirname(output), { recursive: true });
        await writeFile(output, await readFile(source));
      },
    });
  try {
    await mkdir(path.dirname(source), { recursive: true });
    await writeFile(source, "source");
    await writeFile(temporary, "pending derived output");
    // A concurrent writer removes its sibling through rename. Neither the
    // initial identity nor the post-generation identity may include it.
    await run(async () => {
      await rm(temporary);
    });
    expect(await readFile(output, "utf-8")).toBe("source");
    await writeFile(temporary, "another pending derived output");
    await run(async () => {
      panic("An excluded sibling must not invalidate the cache");
    });
    expect(generations).toBe(1);

    // A UUID suffix alone does not make a real input disposable: only an
    // already-excluded destination gives its sibling that disposition.
    await writeFile(sourceTemporary, "real input");
    const rejected = await rejectionOf(
      run(async () => {
        await rm(sourceTemporary);
      }),
    );
    expect(rejected).toMatchObject({ message: "Generation failed: fixture" });
    expect(Bun.inspect(rejected)).toContain(
      "Generator fixture changed its source inputs",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a caller that waited for the lock hashes the inputs it finds", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "generated-cache-"));
  const output = path.join(root, "generated/value.txt");
  const run = async () =>
    withGeneratedOutputCache({
      root,
      name: "fixture",
      environment: "test",
      inputs: ["input.txt"],
      outputs: ["generated/*.txt"],
      generate: async () => {
        await mkdir(path.dirname(output), { recursive: true });
        await writeFile(output, await readFile(path.join(root, "input.txt")));
      },
    });
  try {
    await writeFile(path.join(root, "input.txt"), "first");
    await run();
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked = () => {};
    const holding = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const holder = withGenerationLock({
      lockPath: path.join(root, ".cache/generated-output/fixture.sqlite"),
      run: async () => {
        locked();
        await released;
      },
    });
    await holding;
    // This caller has a cache entry for "first" and now waits for the lock.
    const waiting = run();
    await writeFile(path.join(root, "input.txt"), "second");
    release();
    expect((await holder).isOk()).toBe(true);
    await waiting;
    expect(await readFile(output, "utf-8")).toBe("second");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
