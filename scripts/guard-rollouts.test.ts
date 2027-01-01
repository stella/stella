import { expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { createTestState } from "@stll/test-state";

import { canonicalBaseRef } from "./canonical-base.ts";
import {
  GUARD_ROLLOUT_DIRECTORY,
  GUARD_ROLLOUTS,
  type GuardRollout,
  guardRolloutsFromFiles,
  guardRolloutSource,
} from "./guard-rollout-policy.ts";
import {
  changedLineNumbers,
  createChangedLineReader,
  guardEnforcesFile,
  guardEnforcesLine as productionGuardEnforcesLine,
} from "./guard-rollouts.ts";

const testState = createTestState({ file: import.meta.path, config: {} });

const guardEnforcesLine = (
  options: Parameters<typeof productionGuardEnforcesLine>[0],
) =>
  productionGuardEnforcesLine({
    ...options,
    rollouts: [
      {
        id: "fixture-guard",
        type: "changed-lines",
        expiresAt: "2026-10-20T00:00:00.000Z",
        check: ["bun", "scripts/check-fixture.ts"],
      },
      ...GUARD_ROLLOUTS,
    ],
  });

test("diff scope excludes deletion hunks and includes every inserted line", () => {
  expect([
    ...changedLineNumbers("@@ -1,2 +1,0 @@\n@@ -8 +7,2 @@\n@@ -12 +13 @@"),
  ]).toEqual([7, 8, 13]);
});

const ROOT = path.resolve(import.meta.dirname, "..");
const FIXTURES = ".oxlint-plugins/__fixtures__";
const readFixtures = (directory: string) =>
  readdirSync(path.join(ROOT, directory), {
    encoding: "utf-8",
    recursive: true,
  })
    .filter((name) => /\.fixture(?:\.test)?\.tsx?$/u.test(name))
    .map((name) => {
      const file = `${directory}/${name}`;
      return { file, source: readFileSync(path.join(ROOT, file), "utf-8") };
    });

const fixtures = readFixtures(FIXTURES);
const EXPECT_ERROR_MARKER = /^\s*\/\/\s*expect-error:/u;

test("fixture discovery reads TypeScript and test fixture suffixes", () => {
  const directory = mkdtempSync(path.join(ROOT, ".fixture-discovery-"));
  try {
    writeFileSync(path.join(directory, "rule.fixture.tsx"), "tsx");
    writeFileSync(path.join(directory, "rule.fixture.ts"), "ts");
    writeFileSync(path.join(directory, "rule.fixture.test.ts"), "test-ts");
    writeFileSync(path.join(directory, "rule.fixture.test.tsx"), "test-tsx");
    writeFileSync(path.join(directory, "rule.ts"), "other");
    expect(
      readFixtures(path.basename(directory))
        .map(({ source }) => source)
        .toSorted(),
    ).toEqual(["test-ts", "test-tsx", "ts", "tsx"]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

for (const { id: guard, rules = [] } of GUARD_ROLLOUTS) {
  for (const rule of rules) {
    test(`${rule} enforces every violating fixture line without changed lines`, () => {
      let violations = 0;
      for (const { file, source } of fixtures) {
        for (const [index, line] of source.split("\n").entries()) {
          // Directive fixtures suppress the hit; expect-error fixtures mark it
          // (.oxlint-plugins/README.md). Both name the rule on the line above.
          if (
            !(
              line.includes("oxlint-disable-next-line") ||
              EXPECT_ERROR_MARKER.test(line)
            ) ||
            !line.includes(rule)
          ) {
            continue;
          }
          violations++;
          for (const fixturePath of [file, path.join(ROOT, file)]) {
            expect(
              guardEnforcesLine({
                guard,
                file: fixturePath,
                line: index + 2,
                changedLines: new Map(),
              }),
            ).toBe(true);
          }
        }
      }
      expect(violations).toBeGreaterThan(0);
    });
  }
}

test("fixture scope does not include similarly named directories", () => {
  expect(
    guardEnforcesLine({
      guard: "fixture-guard",
      file: `${FIXTURES}-other/path.ts`,
      line: 1,
      changedLines: new Map(),
    }),
  ).toBe(false);
});

// The source of a guard names its rollout beside the owner it asks, or hands
// the id to `confine-owner`, which asks for it. An import that nothing uses is
// a lint error, so naming the owner means asking it.
const asksForChangedLines = (id: string, source: string) => {
  const code = source.replaceAll(/\/\*[\s\S]*?\*\/|\/\/.*$/gmu, "");
  return (
    code.includes(`"${id}"`) &&
    /\bguardEnforces(?:Line|File)\b|\brollout:/u.test(code)
  );
};

test("the guard of every changed-lines rollout asks which lines changed", () => {
  const root = path.resolve(import.meta.dirname, "..");
  const sources = execFileSync(
    "git",
    ["grep", "-lE", "guardEnforces(Line|File)|rollout:", "--", "*.ts"],
    { cwd: root, encoding: "utf-8", maxBuffer: 2 ** 30 },
  )
    .trim()
    .split("\n")
    .map((file) => ({
      name: path.basename(file),
      text: readFileSync(path.join(root, file), "utf-8"),
    }));
  const judgesEveryLine = GUARD_ROLLOUTS.filter(
    ({ check, id, type }) =>
      type === "changed-lines" &&
      !sources.some(
        ({ name, text }) =>
          // A test proves a guard; it is one only as the rollout's own check.
          (!name.endsWith(".test.ts") ||
            check.some((part) => path.basename(part) === name)) &&
          asksForChangedLines(id, text),
      ),
  );
  // Such a guard is in force everywhere already: its rollout is "full".
  expect(judgesEveryLine.map(({ id }) => id)).toEqual([]);
});

test("a guard asks when its source names the rollout and its scope's owner", () => {
  const asks = (source: string) => asksForChangedLines("some-guard", source);
  expect(asks('guardEnforcesLine({ guard: "some-guard", file, line })')).toBe(
    true,
  );
  expect(
    asks(
      'const GUARD = "some-guard"; const r = ({ asks = guardEnforcesFile }) => asks;',
    ),
  ).toBe(true);
  expect(asks('const id = "some-guard"; own({ rollout: id });')).toBe(true);
  expect(asks('export default { meta: { name: "some-guard" } };')).toBe(false);
  expect(
    asks(
      '// First-week rollout: see guardEnforcesLine.\nconst id = "some-guard";',
    ),
  ).toBe(false);
  expect(asks('guardEnforcesLine({ guard: "other-guard", file, line })')).toBe(
    false,
  );
});

test("a rollout past its deadline still enforces only changed lines", () => {
  const options = {
    guard: "fixture-guard",
    file: "scripts/path.ts",
    changedLines: new Map([["scripts/path.ts", new Set([4])]]),
  };
  expect(guardEnforcesLine({ ...options, line: 3 })).toBe(false);
  expect(guardEnforcesLine({ ...options, line: 4 })).toBe(true);
});

test("a whole-file finding is enforced by any change to the file", () => {
  const enforced = (changedLines: ReadonlyMap<string, ReadonlySet<number>>) =>
    guardEnforcesFile({
      guard: "fixture-guard",
      rollouts: [
        {
          id: "fixture-guard",
          type: "changed-lines",
          expiresAt: "2026-10-20T00:00:00.000Z",
          check: ["bun", "scripts/check-fixture.ts"],
        },
      ],
      file: "scripts/path.ts",
      changedLines,
    });
  expect(enforced(new Map([["scripts/path.ts", new Set([4])]]))).toBe(true);
  // Only lost lines.
  expect(enforced(new Map([["scripts/path.ts", new Set<number>()]]))).toBe(
    true,
  );
  expect(enforced(new Map([["scripts/other.ts", new Set([4])]]))).toBe(false);
});

test("a full scope enforces unchanged lines of the guards it names only", () => {
  const rollouts = ["first-guard", "second-guard"].map((id): GuardRollout => ({
    id,
    type: "changed-lines",
    expiresAt: "2026-10-20T00:00:00.000Z",
    check: ["bun", `scripts/check-${id}.ts`],
  }));
  const enforced = (scope: string) => {
    testState.setEnv("STELLA_GUARD_SCOPE", scope);
    return rollouts
      .map(({ id }) => id)
      .filter((guard) =>
        productionGuardEnforcesLine({
          guard,
          rollouts,
          file: "scripts/path.ts",
          line: 3,
          changedLines: new Map(),
        }),
      );
  };
  expect(enforced("all")).toEqual(["first-guard", "second-guard"]);
  expect(enforced("first-guard")).toEqual(["first-guard"]);
  expect(enforced("second-guard")).toEqual(["second-guard"]);
  expect(enforced("")).toEqual([]);
  // A scope that widens nothing must not read as a clean tree.
  expect(() => enforced("frist-guard")).toThrow(
    "STELLA_GUARD_SCOPE names no guard rollout: frist-guard",
  );
});

const fullRollout = (id: string): GuardRollout => ({
  id,
  type: "full",
  check: ["bun", `scripts/check-${id}.ts`],
});

test("discovery loads every entry of the rollout directory in file name order", () => {
  expect(GUARD_ROLLOUTS.map(({ id }) => guardRolloutSource(id))).toEqual(
    readdirSync(path.join(ROOT, GUARD_ROLLOUT_DIRECTORY))
      .toSorted()
      .map((file) => `${GUARD_ROLLOUT_DIRECTORY}/${file}`),
  );
});

const withRolloutRepo = (run: (root: string) => void) => {
  const root = mkdtempSync(path.join(tmpdir(), "guard-rollouts-"));
  try {
    mkdirSync(path.join(root, GUARD_ROLLOUT_DIRECTORY), { recursive: true });
    copyFileSync(
      path.join(ROOT, "scripts/guard-rollout-policy.ts"),
      path.join(root, "scripts/guard-rollout-policy.ts"),
    );
    run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

test("sparse and batched reads preserve literal paths, changed lines and deletion-only files", () => {
  withRolloutRepo((root) => {
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: root, maxBuffer: 2 ** 20 });
    git("init", "--quiet");
    const write = (file: string, text: string) =>
      writeFileSync(path.join(root, file), text);
    const clean = Array.from({ length: 10 }, (_, index) => `clean-${index}.ts`);
    for (const file of [
      ...clean,
      "odd [a].ts",
      "odd a.ts",
      "line\nbreak.ts",
      "lost.ts",
    ]) {
      write(file, "one\ntwo\n");
    }
    git("add", ".");
    git(
      "-c",
      "user.name=Rollout fixture",
      "-c",
      "user.email=rollout@example.test",
      "commit",
      "-qm",
      "base",
    );
    write("odd [a].ts", "one\ntwo\nthree\n");
    write("odd a.ts", "zero\none\ntwo\n");
    write("line\nbreak.ts", "one\nsecond\n");
    write("lost.ts", "one\n");
    write("new.ts", "first\nsecond\n");
    git("add", "new.ts");
    write("untracked.ts", "new\n");
    const expected = new Map([
      ["odd [a].ts", new Set([3])],
      ["odd a.ts", new Set([1])],
      ["line\nbreak.ts", new Set([2])],
      ["lost.ts", new Set<number>()],
      ["new.ts", new Set([1, 2])],
      ["untracked.ts", new Set([Number.POSITIVE_INFINITY])],
    ]);
    for (const files of [
      [...expected.keys(), ...clean],
      [...clean, ...expected.keys()],
    ]) {
      const read = createChangedLineReader({ root, baseRef: "HEAD" });
      for (const file of files) {
        expect(read(file)).toEqual(expected.get(file));
        expect(read(file)).toBe(read(file));
      }
    }
    const blob = git("rev-parse", "HEAD:lost.ts").toString().trim();
    execFileSync("git", ["update-index", "--index-info"], {
      maxBuffer: 2 ** 20,
      cwd: root,
      input: `100644 ${blob} 2\tconflict.ts\n100644 ${blob} 3\tconflict.ts\n`,
    });
    const read = createChangedLineReader({ root, baseRef: "HEAD" });
    for (const file of clean) {
      expect(read(file)).toBeUndefined();
    }
    expect(read("odd [a].ts")).toEqual(new Set([3]));
    expect(() => read("conflict.ts")).toThrow("Unmerged paths: conflict.ts");
  });
});

const loadRollouts = (root: string) =>
  spawnSync(
    process.execPath,
    [
      "-e",
      'import { GUARD_ROLLOUT_FILES, GUARD_ROLLOUTS } from "./scripts/guard-rollout-policy.ts"; console.log(JSON.stringify({ files: GUARD_ROLLOUT_FILES, rollouts: GUARD_ROLLOUTS }));',
    ],
    { cwd: root, encoding: "utf-8", maxBuffer: 2 ** 20 },
  );

test("parallel rollout branches merge cleanly and both load without an install", () => {
  withRolloutRepo((root) => {
    const git = (...args: string[]) =>
      execFileSync("git", args, {
        cwd: root,
        encoding: "utf-8",
        maxBuffer: 2 ** 20,
      }).trim();
    git("init", "-b", "base");
    git("config", "user.name", "Rollout fixture");
    git("config", "user.email", "rollout@example.test");
    git("add", ".");
    git("commit", "-m", "fixture base");
    // Add in reverse lexical order so discovery must establish its own order.
    for (const id of ["z-guard", "a-guard"]) {
      git("switch", "-c", id, "base");
      mkdirSync(path.join(root, GUARD_ROLLOUT_DIRECTORY), { recursive: true });
      writeFileSync(
        path.join(root, guardRolloutSource(id)),
        JSON.stringify(fullRollout(id)),
      );
      git("add", ".");
      git("commit", "-m", `add ${id}`);
    }
    expect(git("merge-tree", "--write-tree", "a-guard", "z-guard")).toMatch(
      /^[a-f0-9]{40,64}$/u,
    );
    git("merge", "--no-edit", "z-guard");
    const loaded = loadRollouts(root);
    expect(loaded.status).toBe(0);
    expect(loaded.stderr).toBe("");
    expect(JSON.parse(loaded.stdout)).toEqual({
      files: {
        "a-guard": fullRollout("a-guard"),
        "z-guard": fullRollout("z-guard"),
      },
      rollouts: [fullRollout("a-guard"), fullRollout("z-guard")],
    });
  });
});

test.each([
  { label: "invalid JSON", source: "{" },
  { label: "null rollout", source: "null" },
  { label: "missing fields", source: '{ "id": "bad-guard" }' },
  {
    label: "unknown type",
    source: '{ "id": "bad-guard", "type": "other", "check": [] }',
  },
  {
    label: "invalid check",
    source: '{ "id": "bad-guard", "type": "full", "check": [1] }',
  },
  {
    label: "invalid rules",
    source:
      '{ "id": "bad-guard", "type": "full", "check": [], "rules": "rule" }',
  },
  {
    label: "missing expiry",
    source: '{ "id": "bad-guard", "type": "changed-lines", "check": [] }',
  },
  {
    label: "missing generator",
    source: '{ "id": "bad-guard", "type": "autofix", "check": [] }',
  },
  {
    label: "mismatched id",
    source: '{ "id": "other", "type": "full", "check": [] }',
  },
  {
    label: "invalid syntax",
    source: "not json",
  },
])("a bad rollout panics with its path: $label", ({ source }) => {
  withRolloutRepo((root) => {
    const file = guardRolloutSource("bad-guard");
    writeFileSync(path.join(root, file), source);
    const loaded = loadRollouts(root);
    expect(loaded.status).not.toBe(0);
    expect(loaded.stderr).toContain(file);
    expect(loaded.stderr).toContain("AssertionError");
  });
});

test.each(["Guard.json", "a-1.json", "a--b.json", "1a.json"])(
  "an invalid rollout filename panics with its path: %s",
  (file) => {
    withRolloutRepo((root) => {
      const source = `${GUARD_ROLLOUT_DIRECTORY}/${file}`;
      writeFileSync(path.join(root, source), "{}");
      const loaded = loadRollouts(root);
      expect(loaded.status).not.toBe(0);
      expect(loaded.stderr).toContain(source);
      expect(loaded.stderr).toContain("AssertionError");
    });
  },
);

test("a rollout written as a .ts module panics with its path instead of being skipped", () => {
  withRolloutRepo((root) => {
    writeFileSync(
      path.join(root, guardRolloutSource("a-guard")),
      JSON.stringify(fullRollout("a-guard")),
    );
    const source = `${GUARD_ROLLOUT_DIRECTORY}/b-guard.ts`;
    writeFileSync(
      path.join(root, source),
      `export default ${JSON.stringify(fullRollout("b-guard"))};`,
    );
    const loaded = loadRollouts(root);
    expect(loaded.status).not.toBe(0);
    expect(loaded.stdout).toBe("");
    expect(loaded.stderr).toContain(
      `${GUARD_ROLLOUT_DIRECTORY} holds only <kebab-case-id>.json rollouts; rename or remove ${source}`,
    );
  });
});

test.each([".gitkeep", "README.md", "a-guard.json.ts", "schema.d.ts"])(
  "a non-rollout entry in the rollout directory panics with its path: %s",
  (file) => {
    withRolloutRepo((root) => {
      const source = `${GUARD_ROLLOUT_DIRECTORY}/${file}`;
      writeFileSync(path.join(root, source), "");
      const loaded = loadRollouts(root);
      expect(loaded.status).not.toBe(0);
      expect(loaded.stderr).toContain(source);
      expect(loaded.stderr).toContain("AssertionError");
    });
  },
);

test("a nested directory in the rollout directory panics with its path", () => {
  withRolloutRepo((root) => {
    const source = `${GUARD_ROLLOUT_DIRECTORY}/nested`;
    mkdirSync(path.join(root, source));
    const loaded = loadRollouts(root);
    expect(loaded.status).not.toBe(0);
    expect(loaded.stderr).toContain(source);
    expect(loaded.stderr).toContain("AssertionError");
  });
});

test("rollouts from separate files preserve registry order", () => {
  expect(
    guardRolloutsFromFiles({
      "a-guard": fullRollout("a-guard"),
      "z-guard": fullRollout("z-guard"),
    }),
  ).toEqual([fullRollout("a-guard"), fullRollout("z-guard")]);
});

test("a rollout whose file name differs from its id panics", () => {
  expect(() =>
    guardRolloutsFromFiles({ renamed: fullRollout("a-guard") }),
  ).toThrow("guard rollout filename must match id: renamed.json (a-guard)");
});

test("a duplicate rollout id panics through the file name contract", () => {
  expect(() =>
    guardRolloutsFromFiles({
      "a-guard": fullRollout("a-guard"),
      "b-guard": fullRollout("a-guard"),
    }),
  ).toThrow("guard rollout filename must match id: b-guard.json (a-guard)");
});

const CANONICAL_REMOTE = "https://github.com/stella/stella.git";
const FORK_REMOTE = "https://github.com/someone/stella.git";

const baseWithRemotes = (remotes: Record<string, string>) => {
  const root = mkdtempSync(path.join(tmpdir(), "canonical-base-"));
  try {
    execFileSync("git", ["init", "--quiet"], { cwd: root, maxBuffer: 2 ** 30 });
    for (const [name, url] of Object.entries(remotes)) {
      execFileSync("git", ["remote", "add", name, url], {
        cwd: root,
        maxBuffer: 2 ** 30,
      });
    }
    return canonicalBaseRef(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

test("the comparison base is main on the canonical remote, whatever its name", () => {
  expect(baseWithRemotes({ origin: CANONICAL_REMOTE })).toEqual({
    type: "ok",
    ref: "origin/main",
  });
  expect(
    baseWithRemotes({ origin: FORK_REMOTE, upstream: CANONICAL_REMOTE }),
  ).toEqual({ type: "ok", ref: "upstream/main" });
  // A fork's main is never a silent stand-in: the helper says how to add
  // the remote instead.
  expect(baseWithRemotes({ origin: FORK_REMOTE })).toEqual({
    type: "failed",
    detail: expect.stringMatching(/git remote add upstream/u),
  });
});

test.each([
  "scripts/guard-rollouts.ts",
  "scripts/lint-oxlint-fixtures.sh",
  "scripts/check-parser-versions.ts",
])("%s resolves its base instead of naming origin/main", (file) => {
  expect(readFileSync(path.join(ROOT, file), "utf-8")).not.toContain(
    "origin/main",
  );
});
