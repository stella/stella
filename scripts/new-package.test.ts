import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { parseArgs, scaffoldPackage } from "./new-package";

const REPO_ROOT = path.resolve(import.meta.dir, "..");

const KNIP_FIXTURE = `{
  "workspaces": {
    ".": {
      "entry": ["scripts/*.ts"]
    },
    "apps/api": {
      "entry": ["src/server.ts!"]
    },
    "packages/alpha": {
      "entry": ["src/**/*.test.ts"]
    },
    // A comment JSON.parse/stringify would drop.
    "packages/zulu": {
      "entry": ["src/**/*.test.ts"]
    }
  },
  "ignoreWorkspaces": ["packages/typescript-config"]
}
`;

// The last `packages/*` key is not the last workspace: appending after it must
// keep the comma its closing brace carries.
const KNIP_TRAILING_FIXTURE = `{
  "workspaces": {
    "packages/alpha": {
      "entry": ["src/**/*.test.ts"]
    },
    "packages/zulu": {
      "entry": ["src/**/*.test.ts"]
    },
    "apps/web": {
      "entry": ["src/client.tsx"]
    }
  }
}
`;

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { force: true, recursive: true });
  }
});

const createRoot = (knip = KNIP_FIXTURE): string => {
  const root = mkdtempSync(path.join(tmpdir(), "stella-new-package-"));
  roots.push(root);
  writeFileSync(path.join(root, "knip.json"), knip);
  return root;
};

const read = (root: string, rel: string): string =>
  readFileSync(path.join(root, rel), "utf-8");

test("scaffolds the package files and registers the knip workspace", () => {
  const root = createRoot();

  const result = scaffoldPackage({
    name: "matter-dates",
    description: "matter date arithmetic shared by the API and the web client",
    root,
  });

  expect(result).toEqual({
    status: "created",
    files: [
      "packages/matter-dates/package.json",
      "packages/matter-dates/tsconfig.json",
      "packages/matter-dates/bunfig.toml",
      "packages/matter-dates/src/index.ts",
      "packages/matter-dates/README.md",
      "knip.json",
    ],
  });

  const manifest: unknown = JSON.parse(
    read(root, "packages/matter-dates/package.json"),
  );
  expect(manifest).toMatchObject({
    name: "@stll/matter-dates",
    version: "0.0.0",
    private: true,
    description: "matter date arithmetic shared by the API and the web client",
    exports: { ".": "./src/index.ts" },
    scripts: {
      clean: "git clean -xdf .cache .turbo node_modules",
      test: "bun test src",
      typecheck: "bun check -i --no-pretty --all --project=tsconfig.json",
      lint: "cd ../.. && bun scripts/lint.ts packages/matter-dates",
      "lint:fix": "cd ../.. && bun scripts/lint.ts --fix packages/matter-dates",
    },
    devDependencies: {
      "@stll/typescript-config": "workspace:*",
      "bun-types": "catalog:",
    },
  });
  expect(read(root, "packages/matter-dates/package.json")).not.toContain(
    '"test:property"',
  );

  const bunfig: unknown = Bun.TOML.parse(
    read(root, "packages/matter-dates/bunfig.toml"),
  );
  expect(bunfig).toEqual({
    install: { auto: "disable" },
    test: {
      preload: ["../../packages/scripts/src/test-event-loop-watchdog.ts"],
    },
  });
  expect(
    existsSync(
      path.resolve(
        REPO_ROOT,
        "packages/matter-dates",
        "../../packages/scripts/src/test-event-loop-watchdog.ts",
      ),
    ),
  ).toBe(true);

  expect(read(root, "packages/matter-dates/src/index.ts")).toContain(
    "export {};",
  );
  expect(read(root, "packages/matter-dates/README.md")).toContain(
    "## What lives here",
  );
  expect(JSON.parse(read(root, "packages/matter-dates/tsconfig.json"))).toEqual(
    {
      extends: "@stll/typescript-config/base.json",
      compilerOptions: {
        lib: ["ESNext"],
        module: "ESNext",
        types: ["bun-types"],
      },
      include: ["."],
      exclude: ["node_modules"],
    },
  );

  const knip = read(root, "knip.json");
  expect(knip).toContain("// A comment JSON.parse/stringify would drop.");
  expect(knip.indexOf('"packages/alpha"')).toBeLessThan(
    knip.indexOf('"packages/matter-dates"'),
  );
  expect(knip.indexOf('"packages/matter-dates"')).toBeLessThan(
    knip.indexOf('"packages/zulu"'),
  );
  expect(knip).toContain('      "entry": ["src/**/*.test.ts"]\n');
  expect(JSON.parse(knip.replaceAll(/^\s*\/\/.*$/gmu, ""))).toMatchObject({
    workspaces: {
      "packages/matter-dates": {
        entry: ["src/**/*.test.ts"],
      },
    },
  });
});

test("scaffolds test:property and property-testing devDependencies with --with-property-tests", () => {
  const root = createRoot();

  const result = scaffoldPackage({
    name: "matter-dates",
    description: "matter date arithmetic shared by the API and the web client",
    root,
    withPropertyTests: true,
  });
  expect(result.status).toBe("created");

  const rawManifest = read(root, "packages/matter-dates/package.json");
  const manifest: unknown = JSON.parse(rawManifest);
  const expectedPropertyScript =
    "bun test --preload @stll/property-testing/preload $(grep -rlE 'fc\\.assert|assertProperty' src --include='*.test.ts')";

  expect(manifest).toMatchObject({
    scripts: {
      "test:property": expectedPropertyScript,
    },
    devDependencies: {
      "@stll/property-testing": "workspace:*",
      "@stll/typescript-config": "workspace:*",
      "bun-types": "catalog:",
      "fast-check": "catalog:",
    },
  });

  // Verify the generated selector matches packages/property-testing/src/convention.test.ts:
  // selects fc.assert and assertProperty tests, ignores ordinary and regex-wildcard lookalikes.
  const selector = /\$\((grep\s[^)]+)\)/u.exec(expectedPropertyScript)?.at(1);
  expect(selector).toBeDefined();
  const pkgDir = path.join(root, "packages/matter-dates");
  writeFileSync(
    path.join(pkgDir, "src/legacy.test.ts"),
    "fc.assert(property);\n",
  );
  writeFileSync(
    path.join(pkgDir, "src/shared.test.ts"),
    'assertProperty("shared", property);\n',
  );
  writeFileSync(
    path.join(pkgDir, "src/ordinary.test.ts"),
    'test("ordinary", () => {});\n',
  );
  writeFileSync(
    path.join(pkgDir, "src/not-dot.test.ts"),
    "fcXassert(property);\n",
  );

  const selection = Bun.spawnSync(["sh", "-c", selector ?? ""], {
    cwd: pkgDir,
    stderr: "pipe",
    stdout: "pipe",
  });
  expect(selection.exitCode).toBe(0);
  expect(selection.stderr.toString()).toBe("");
  expect(
    selection.stdout.toString().trim().split("\n").filter(Boolean).toSorted(),
  ).toEqual(["src/legacy.test.ts", "src/shared.test.ts"]);

  const formatter = Bun.spawnSync(
    [
      process.execPath,
      "fmt",
      "--stdin-filepath",
      "packages/matter-dates/package.json",
    ],
    {
      cwd: REPO_ROOT,
      stdin: Buffer.from(rawManifest),
      stderr: "pipe",
      stdout: "pipe",
    },
  );
  expect(formatter.stderr.toString()).toBe("");
  expect(formatter.exitCode).toBe(0);
  expect(formatter.stdout.toString()).toBe(rawManifest);
});

// The scaffold's own output is the fixture, and bun fmt is the oracle: no
// hand-written expectation can drift away from what the formatter does.
test("scaffolded files need no formatting pass", () => {
  const root = createRoot();
  const result = scaffoldPackage({
    name: "matter-dates",
    description: "matter date arithmetic shared by the API and the web client",
    root,
  });
  if (result.status !== "created") {
    throw new Error(`scaffold rejected: ${result.message}`);
  }

  // The formatter has no TOML parser.
  const scaffolded = result.files.filter(
    (rel) => rel !== "knip.json" && !rel.endsWith(".toml"),
  );
  const before = scaffolded.map((rel) => read(root, rel));

  // Each file is formatted at its repository path, under the root bunfig.toml.
  const formatted = scaffolded.map((rel, index) => {
    const formatter = Bun.spawnSync(
      [process.execPath, "fmt", "--stdin-filepath", rel],
      {
        cwd: REPO_ROOT,
        stdin: Buffer.from(before[index] ?? ""),
        stderr: "pipe",
        stdout: "pipe",
      },
    );
    expect(formatter.stderr.toString()).toBe("");
    expect(formatter.exitCode).toBe(0);
    return formatter.stdout.toString();
  });

  expect(formatted).toEqual(before);
});

test("appends after the last packages entry when the name sorts last", () => {
  const root = createRoot();

  expect(
    scaffoldPackage({ name: "zzz-last", description: "sorts last", root })
      .status,
  ).toBe("created");

  const knip = read(root, "knip.json");
  expect(knip.indexOf('"packages/zulu"')).toBeLessThan(
    knip.indexOf('"packages/zzz-last"'),
  );
  expect(JSON.parse(knip.replaceAll(/^\s*\/\/.*$/gmu, ""))).toMatchObject({
    workspaces: {
      "packages/zzz-last": { entry: ["src/**/*.test.ts"] },
    },
  });
});

test("keeps the trailing comma when a non-package workspace follows", () => {
  const root = createRoot(KNIP_TRAILING_FIXTURE);

  expect(
    scaffoldPackage({ name: "zzz-last", description: "sorts last", root })
      .status,
  ).toBe("created");

  const knip = read(root, "knip.json");
  expect(JSON.parse(knip)).toMatchObject({
    workspaces: {
      "packages/zzz-last": { entry: ["src/**/*.test.ts"] },
      "apps/web": { entry: ["src/client.tsx"] },
    },
  });
});

test("rejects a knip.json with no packages workspace and writes nothing", () => {
  const root = createRoot(
    '{\n  "workspaces": {\n    "apps/api": {\n      "entry": ["src/server.ts!"]\n    }\n  }\n}\n',
  );

  const result = scaffoldPackage({
    name: "matter-dates",
    description: "shared matter dates",
    root,
  });

  expect(result.status).toBe("rejected");
  expect(existsSync(path.join(root, "packages/matter-dates"))).toBe(false);
});

test("rejects a name that is not kebab-case", () => {
  const root = createRoot();

  const result = scaffoldPackage({
    name: "Matter_Dates",
    description: "shared matter dates",
    root,
  });

  expect(result.status).toBe("rejected");
  expect(read(root, "knip.json")).toBe(KNIP_FIXTURE);
});

test("rejects a package directory that already exists", () => {
  const root = createRoot();
  mkdirSync(path.join(root, "packages/alpha"), { recursive: true });

  const result = scaffoldPackage({
    name: "alpha",
    description: "already extracted",
    root,
  });

  expect(result).toEqual({
    status: "rejected",
    message: "packages/alpha already exists",
  });
});

test("rejects a missing or empty description", () => {
  expect(parseArgs(["matter-dates"]).status).toBe("error");
  expect(parseArgs(["matter-dates", "--description", "   "]).status).toBe(
    "error",
  );
  expect(
    parseArgs(["matter-dates", "--description", "shared matter dates"]),
  ).toMatchObject({
    status: "ok",
    name: "matter-dates",
    description: "shared matter dates",
    withPropertyTests: false,
  });
  expect(
    parseArgs([
      "matter-dates",
      "--description",
      "shared matter dates",
      "--with-property-tests",
    ]),
  ).toMatchObject({
    status: "ok",
    name: "matter-dates",
    description: "shared matter dates",
    withPropertyTests: true,
  });
});
