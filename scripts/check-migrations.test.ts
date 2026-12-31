import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { selectApiTestImpact } from "./api-test-impact";
import { POLICY_TEXT_TESTS } from "./check-migration-schema";
import { changedPathsKeepFullSuite } from "./ci-postgres-test-plan";

const fixtures: string[] = [];
// Host git config (signed tags, hooks) must not change fixture repositories.
const HERMETIC_GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};
const table = (
  type = "text",
) => `import { pgTable, ${type} } from "drizzle-orm/pg-core";
export const items = pgTable("items", { value: ${type}("value") });
`;
const createFixture = ({ linkModules = true } = {}) => {
  const root = mkdtempSync(path.join(tmpdir(), "migration-guard-"));
  fixtures.push(root);
  mkdirSync(path.join(root, "apps/api/src/db/schema"), { recursive: true });
  writeFileSync(
    path.join(root, "apps/api/drizzle.config.ts"),
    'export default { schema: ["./src/db/schema/one.ts", "./src/db/schema/two.ts"] };\n',
  );
  writeFileSync(path.join(root, "apps/api/src/db/schema/one.ts"), table());
  writeFileSync(path.join(root, "apps/api/src/db/schema/two.ts"), "");
  for (const file of POLICY_TEXT_TESTS) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), "");
  }
  writeFileSync(path.join(root, ".gitignore"), "node_modules/\n");
  writeFileSync(
    path.join(root, "package.json"),
    '{"private":true,"workspaces":["packages/*"]}\n',
  );
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], {
      cwd: root,
      env: HERMETIC_GIT_ENV,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  };
  git("init", "-b", "main");
  git("config", "user.name", "Test User");
  git("config", "user.email", "test@example.com");
  git("add", ".");
  git("commit", "-m", "base");
  git("tag", "base");
  if (linkModules) {
    const sourceModules = path.resolve(import.meta.dir, "../node_modules");
    const fixtureModules = path.join(root, "node_modules");
    mkdirSync(fixtureModules);
    for (const entry of readdirSync(sourceModules)) {
      symlinkSync(
        path.join(sourceModules, entry),
        path.join(fixtureModules, entry),
      );
    }
  }
  return { root, git };
};
const runGuard = (
  root: string,
  env: Readonly<Record<string, string | undefined>> = HERMETIC_GIT_ENV,
) =>
  Bun.spawnSync(
    ["bun", path.resolve(import.meta.dir, "check-migration-schema.ts"), "base"],
    { cwd: root, env, stdout: "pipe", stderr: "pipe" },
  );
afterEach(() => {
  for (const fixture of fixtures.splice(0)) {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test("a pure table move between schema files passes", () => {
  const { root, git } = createFixture();
  writeFileSync(path.join(root, "apps/api/src/db/schema/one.ts"), "");
  writeFileSync(path.join(root, "apps/api/src/db/schema/two.ts"), table());
  git("add", ".");
  git("commit", "-m", "move table");
  expect(runGuard(root).exitCode).toBe(0);
});

test("a table move with a changed column type fails", () => {
  const { root, git } = createFixture();
  writeFileSync(path.join(root, "apps/api/src/db/schema/one.ts"), "");
  writeFileSync(
    path.join(root, "apps/api/src/db/schema/two.ts"),
    table("integer"),
  );
  git("add", ".");
  git("commit", "-m", "move and change table");
  const result = runGuard(root);
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain(
    "ERROR: Database schema changed without a migration file in apps/api/drizzle/.",
  );
});

const policyTable = ({ column = "text", policy = "" } = {}) =>
  `import { sql } from "drizzle-orm";
import { pgPolicy, pgTable, ${column} } from "drizzle-orm/pg-core";
export const items = pgTable("items", { value: ${column}("value") }, () => [${policy}]);
`;
const policySource = ({
  as = "permissive",
  command = "all",
  name = "items_access",
  role = "public",
  text = "true",
} = {}) =>
  `pgPolicy("${name}", { as: "${as}", for: "${command}", to: "${role}", using: sql\`${text}\`, withCheck: sql\`${text}\` })`;

const runGuardOnPolicyChange = (head: string) => {
  const { root, git } = createFixture();
  const schemaFile = path.join(root, "apps/api/src/db/schema/one.ts");
  writeFileSync(schemaFile, policyTable({ policy: policySource() }));
  git("commit", "-am", "add policy");
  git("tag", "-f", "base");
  writeFileSync(schemaFile, head);
  git("commit", "-am", "change policy");
  return runGuard(root);
};

test("only a policy's USING and WITH CHECK texts are left to the comparison with the migrations", () => {
  const result = runGuardOnPolicyChange(
    policyTable({ policy: policySource({ text: "value is not null" }) }),
  );
  expect(result.exitCode, result.stderr.toString()).toBe(0);
});

test.each([
  { change: "removed policy", head: policyTable() },
  {
    change: "added policy",
    head: policyTable({
      policy: `${policySource()}, ${policySource({ name: "items_more" })}`,
    }),
  },
  {
    change: "renamed policy",
    head: policyTable({ policy: policySource({ name: "items_other" }) }),
  },
  {
    change: "changed role",
    head: policyTable({ policy: policySource({ role: "current_user" }) }),
  },
  {
    change: "changed command",
    head: policyTable({ policy: policySource({ command: "update" }) }),
  },
  {
    change: "restrictive policy",
    head: policyTable({ policy: policySource({ as: "restrictive" }) }),
  },
  {
    change: "changed column beside a changed policy text",
    head: policyTable({
      column: "integer",
      policy: policySource({ text: "value is not null" }),
    }),
  },
])("a $change without a migration fails", ({ head }) => {
  const result = runGuardOnPolicyChange(head);
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain(
    "ERROR: Database schema changed without a migration file in apps/api/drizzle/.",
  );
});

test.each(POLICY_TEXT_TESTS)("the check fails without %s", (file) => {
  const { root } = createFixture();
  rmSync(path.join(root, file));
  const result = runGuard(root);
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain(`ERROR: ${file} is missing`);
});

test("a schema or migration change runs every API and Postgres test, the policy texts' included", () => {
  const root = path.resolve(import.meta.dir, "..");
  for (const file of POLICY_TEXT_TESTS) {
    expect(existsSync(path.join(root, file)), file).toBe(true);
  }
  for (const file of [
    "apps/api/src/db/rls.ts",
    "apps/api/src/db/schema/entities.ts",
    "apps/api/drizzle/20261030000000_change/migration.sql",
  ]) {
    expect(selectApiTestImpact({ root, changed: [file] }).mode, file).toBe(
      "all",
    );
    for (const event of ["pull_request", "merge_group"]) {
      expect(
        changedPathsKeepFullSuite({
          event,
          scopeUnknown: false,
          changed: [file],
          root,
        }),
        `${event} ${file}`,
      ).toBe(true);
    }
  }
});

test("a column change with a migration folder passes", () => {
  const { root, git } = createFixture();
  writeFileSync(
    path.join(root, "apps/api/src/db/schema/one.ts"),
    table("integer"),
  );
  mkdirSync(path.join(root, "apps/api/drizzle/20261030000000_change"), {
    recursive: true,
  });
  writeFileSync(
    path.join(root, "apps/api/drizzle/20261030000000_change/migration.sql"),
    "ALTER TABLE items ALTER COLUMN value TYPE integer;\n",
  );
  git("add", ".");
  git("commit", "-m", "change table");
  expect(runGuard(root).exitCode).toBe(0);
});

test("a column change and its migration may both be uncommitted", () => {
  const { root } = createFixture();
  writeFileSync(
    path.join(root, "apps/api/src/db/schema/one.ts"),
    table("integer"),
  );
  expect(runGuard(root).exitCode).toBe(1);
  mkdirSync(path.join(root, "apps/api/drizzle/20261030000000_change"), {
    recursive: true,
  });
  writeFileSync(
    path.join(root, "apps/api/drizzle/20261030000000_change/migration.sql"),
    "ALTER TABLE items ALTER COLUMN value TYPE integer;\n",
  );
  expect(runGuard(root).exitCode).toBe(0);
});

test("the coverage script lints a migration that is not committed yet", () => {
  const { root } = createFixture({ linkModules: false });
  const migration = "apps/api/drizzle/20261030000000_change/migration.sql";
  mkdirSync(path.dirname(path.join(root, migration)), { recursive: true });
  writeFileSync(path.join(root, migration), "SELECT 1;\n");
  // Records the commands instead of running them: the script picks the files.
  const bin = path.join(root, "node_modules/.bin");
  const log = path.join(bin, "calls");
  mkdirSync(bin, { recursive: true });
  writeFileSync(
    path.join(bin, "bun"),
    `#!/usr/bin/env bash\ncase "$1" in\n  */git-path-list.ts) exec "${process.execPath}" "$@" ;;\nesac\necho "$*" >> "$CALLS"\n`,
  );
  chmodSync(path.join(bin, "bun"), 0o755);
  const result = Bun.spawnSync(
    ["bash", path.resolve(import.meta.dir, "check-migrations.sh")],
    {
      cwd: root,
      env: {
        ...HERMETIC_GIT_ENV,
        BASE_REF: "base",
        CALLS: log,
        PATH: `${bin}${path.delimiter}${process.env["PATH"] ?? ""}`,
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  const calls = readFileSync(log, "utf-8").split("\n");
  expect(calls).toContain(`scripts/check-migration-safety.ts ${migration}`);
  expect(calls).toContain(`--bun squawk ${migration}`);
});

test("a snapshot that cannot be built fails the check in either tree", () => {
  for (const broken of ["base", "head"] as const) {
    const { root, git } = createFixture();
    const schema = path.join(root, "apps/api/src/db/schema/one.ts");
    const unbuildable = 'throw new Error("unbuildable schema");\n';
    if (broken === "base") {
      writeFileSync(schema, unbuildable);
      git("commit", "--quiet", "--amend", "--all", "--no-edit");
      git("tag", "--force", "base");
      writeFileSync(schema, table());
    } else {
      writeFileSync(schema, unbuildable);
    }
    git("commit", "--quiet", "--all", "-m", `break the ${broken} schema`);
    const result = runGuard(root);
    expect(result.exitCode, broken).not.toBe(0);
    expect(result.stderr.toString(), broken).toContain("unbuildable schema");
  }
});

test("an empty migration file does not count as providing one", () => {
  const { root, git } = createFixture();
  writeFileSync(
    path.join(root, "apps/api/src/db/schema/one.ts"),
    table("integer"),
  );
  mkdirSync(path.join(root, "apps/api/drizzle/20261030000000_change"), {
    recursive: true,
  });
  writeFileSync(
    path.join(root, "apps/api/drizzle/20261030000000_change/migration.sql"),
    "\n",
  );
  git("add", ".");
  git("commit", "-m", "change table");
  expect(runGuard(root).exitCode).toBe(1);
});

test("deleting an existing migration does not count as providing one", () => {
  const { root, git } = createFixture();
  mkdirSync(path.join(root, "apps/api/drizzle/20261029000000_existing"), {
    recursive: true,
  });
  writeFileSync(
    path.join(root, "apps/api/drizzle/20261029000000_existing/migration.sql"),
    "CREATE TABLE items (value text);\n",
  );
  git("add", ".");
  git("commit", "-m", "existing migration");
  git("tag", "-f", "base");
  writeFileSync(
    path.join(root, "apps/api/src/db/schema/one.ts"),
    table("integer"),
  );
  rmSync(path.join(root, "apps/api/drizzle/20261029000000_existing"), {
    recursive: true,
    force: true,
  });
  git("add", "-A", ".");
  git("commit", "-m", "change table and drop a migration");
  expect(runGuard(root).exitCode).toBe(1);
});

test("a table in a configured non-public schema needs a migration", () => {
  const { root, git } = createFixture();
  writeFileSync(
    path.join(root, "apps/api/drizzle.config.ts"),
    'export default { schema: ["./src/db/schema/one.ts", "./src/db/schema/two.ts"], schemaFilter: ["public", "custom"] };\n',
  );
  git("add", ".");
  git("commit", "-m", "configure schemas");
  git("tag", "-f", "base");
  writeFileSync(
    path.join(root, "apps/api/src/db/schema/two.ts"),
    'import { pgSchema, text } from "drizzle-orm/pg-core";\nexport const custom = pgSchema("custom");\nexport const notes = custom.table("notes", { value: text("value") });\n',
  );
  git("add", ".");
  git("commit", "-m", "add custom schema table");
  expect(runGuard(root).exitCode).toBe(1);
});

test("a non-SQL file in a migration folder does not hide a schema change", () => {
  const { root, git } = createFixture();
  writeFileSync(
    path.join(root, "apps/api/src/db/schema/one.ts"),
    table("integer"),
  );
  mkdirSync(path.join(root, "apps/api/drizzle/existing"), { recursive: true });
  writeFileSync(
    path.join(root, "apps/api/drizzle/existing/README.md"),
    "note\n",
  );
  git("add", ".");
  git("commit", "-m", "change schema and migration note");
  expect(runGuard(root).exitCode).toBe(1);
});

test("a workspace helper change is resolved independently in each tree", () => {
  const { root, git } = createFixture();
  const packageRoot = path.join(root, "packages/schema-helper");
  mkdirSync(packageRoot, { recursive: true });
  writeFileSync(
    path.join(packageRoot, "package.json"),
    '{"name":"@fixture/schema-helper","type":"module","exports":"./index.ts"}\n',
  );
  writeFileSync(
    path.join(packageRoot, "index.ts"),
    'import { text } from "drizzle-orm/pg-core";\nexport const column = () => text("value");\n',
  );
  writeFileSync(
    path.join(root, "apps/api/src/db/schema/one.ts"),
    'import { pgTable } from "drizzle-orm/pg-core";\nimport { column } from "@fixture/schema-helper";\nexport const items = pgTable("items", { value: column() });\n',
  );
  mkdirSync(path.join(root, "node_modules/@fixture"), { recursive: true });
  symlinkSync(
    packageRoot,
    path.join(root, "node_modules/@fixture/schema-helper"),
  );
  git("add", ".");
  git("commit", "-m", "add schema helper");
  git("tag", "-f", "base");
  writeFileSync(
    path.join(packageRoot, "index.ts"),
    'import { integer } from "drizzle-orm/pg-core";\nexport const column = () => integer("value");\n',
  );
  git("add", ".");
  git("commit", "-m", "change schema helper");
  expect(runGuard(root).exitCode).toBe(1);
});

test("a base whose dependencies differ from the branch's builds with its own install", () => {
  // Only local packages, so both installs run offline.
  const { root, git } = createFixture({ linkModules: false });
  const install = () => {
    const result = Bun.spawnSync(["bun", "install"], {
      cwd: root,
      env: HERMETIC_GIT_ENV,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  };
  const dependency = path.join(root, "vendor/legacy-name");
  mkdirSync(dependency, { recursive: true });
  writeFileSync(
    path.join(dependency, "package.json"),
    '{"name":"legacy-name","version":"1.0.0","type":"module","exports":"./index.js"}\n',
  );
  writeFileSync(
    path.join(dependency, "index.js"),
    'export const name = "items";\n',
  );
  writeFileSync(
    path.join(root, "package.json"),
    '{"private":true,"workspaces":["packages/*"],"dependencies":{"legacy-name":"file:./vendor/legacy-name"}}\n',
  );
  writeFileSync(
    path.join(root, "apps/api/src/db/schema/one.ts"),
    'import { name } from "legacy-name";\nexport const label = name;\n',
  );
  install();
  git("add", ".");
  git("commit", "-m", "read a name from a dependency");
  git("tag", "-f", "base");
  // The branch drops the dependency, so its install no longer has it.
  writeFileSync(
    path.join(root, "package.json"),
    '{"private":true,"workspaces":["packages/*"]}\n',
  );
  writeFileSync(
    path.join(root, "apps/api/src/db/schema/one.ts"),
    'export const label = "items";\n',
  );
  install();
  git("add", ".");
  git("commit", "-m", "drop the dependency");
  const result = runGuard(root);
  expect(result.exitCode, result.stderr.toString()).toBe(0);
});

test("a failed worktree add preserves its error and removes the temporary directory", () => {
  const { root } = createFixture();
  const bin = path.join(root, "test-bin");
  mkdirSync(bin);
  const gitPath = Bun.spawnSync(["which", "git"]).stdout.toString().trim();
  writeFileSync(
    path.join(bin, "git"),
    `#!/bin/sh\nif [ "$1 $2" = "worktree add" ]; then echo "injected add failure" >&2; exit 23; fi\nexec "${gitPath}" "$@"\n`,
  );
  chmodSync(path.join(bin, "git"), 0o755);
  const before = new Set(
    readdirSync(tmpdir()).filter((entry) =>
      entry.startsWith("migration-schema-base-"),
    ),
  );
  const result = runGuard(root, {
    ...HERMETIC_GIT_ENV,
    PATH: `${bin}:${process.env["PATH"] ?? ""}`,
  });
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain("injected add failure");
  expect(
    readdirSync(tmpdir()).filter(
      (entry) =>
        entry.startsWith("migration-schema-base-") && !before.has(entry),
    ),
  ).toEqual([]);
});

test("an unrelated comment in a schema file passes", () => {
  const { root, git } = createFixture();
  writeFileSync(
    path.join(root, "apps/api/src/db/schema/one.ts"),
    `// ownership note\n${table()}`,
  );
  git("add", ".");
  git("commit", "-m", "document schema");
  expect(runGuard(root).exitCode).toBe(0);
});

test("a schema change on an advanced base branch does not fail an unrelated branch", () => {
  const { root, git } = createFixture();
  git("switch", "-c", "feature");
  writeFileSync(
    path.join(root, "apps/api/src/db/schema/one.ts"),
    `// ownership note\n${table()}`,
  );
  git("add", ".");
  git("commit", "-m", "document schema");
  git("switch", "main");
  writeFileSync(
    path.join(root, "apps/api/src/db/schema/one.ts"),
    table("integer"),
  );
  mkdirSync(path.join(root, "apps/api/drizzle/20261030000000_change"), {
    recursive: true,
  });
  writeFileSync(
    path.join(root, "apps/api/drizzle/20261030000000_change/migration.sql"),
    "ALTER TABLE items ALTER COLUMN value TYPE integer;\n",
  );
  git("add", ".");
  git("commit", "-m", "change table on main");
  git("tag", "-f", "base", "main");
  git("switch", "feature");
  expect(runGuard(root).exitCode).toBe(0);
});

const tables = (...names: string[]) =>
  `import { pgTable, text } from "drizzle-orm/pg-core";\n${names
    .map(
      (name) =>
        `export const ${name} = pgTable("${name}", { value: text("value") });\n`,
    )
    .join("")}`;

test("a table move that reorders several tables passes", () => {
  const { root, git } = createFixture();
  writeFileSync(
    path.join(root, "apps/api/src/db/schema/one.ts"),
    tables("alpha", "beta"),
  );
  writeFileSync(
    path.join(root, "apps/api/src/db/schema/two.ts"),
    tables("gamma"),
  );
  git("add", ".");
  git("commit", "-m", "several tables");
  git("tag", "-f", "base");
  writeFileSync(
    path.join(root, "apps/api/src/db/schema/one.ts"),
    tables("beta"),
  );
  writeFileSync(
    path.join(root, "apps/api/src/db/schema/two.ts"),
    tables("gamma", "alpha"),
  );
  git("add", ".");
  git("commit", "-m", "move alpha");
  expect(runGuard(root).exitCode).toBe(0);
});

test("a column type change among several tables fails", () => {
  const { root, git } = createFixture();
  writeFileSync(
    path.join(root, "apps/api/src/db/schema/two.ts"),
    tables("alpha", "beta"),
  );
  git("add", ".");
  git("commit", "-m", "several tables");
  git("tag", "-f", "base");
  writeFileSync(
    path.join(root, "apps/api/src/db/schema/two.ts"),
    tables("beta").replace(
      'import { pgTable, text } from "drizzle-orm/pg-core";\n',
      'import { integer, pgTable, text } from "drizzle-orm/pg-core";\nexport const alpha = pgTable("alpha", { value: integer("value") });\n',
    ),
  );
  git("add", ".");
  git("commit", "-m", "change alpha");
  expect(runGuard(root).exitCode).toBe(1);
});
