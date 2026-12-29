import { describe, expect, test } from "bun:test";
import { is } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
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

import { ONLINE_LIFECYCLE } from "./online-migration-entry";
import type {
  OnlineLifecycle,
  OnlineMigrationEntry,
} from "./online-migration-entry";
import {
  ONLINE_MIGRATION_ENTRIES,
  orderOnlineMigrationEntries,
} from "./online-migration-registry";
import {
  ONLINE_INDEX_REPLACEMENTS,
  replacementTableName,
} from "./online-migrations";
import * as schema from "./schema";
import { SPACE_RECLAIM_INDEXES } from "./space-reclaim-maintenance";

const root = path.resolve(import.meta.dirname, "../../../..");
type FixtureOrder = { revision: number } | { introducedBy: string };
const stamped = (stamp: string) => ({ introducedBy: `${stamp}_fixture` });
const fixtureEntry = (id: string, order: FixtureOrder) =>
  ({
    id,
    ...order,
    lifecycle: ONLINE_LIFECYCLE.pending,
    type: "indexes",
    values: [
      {
        name: id,
        tableName: "fixture",
        introducedBy: "fixture",
        isUnique: false,
        definitionBody: "ON public.fixture USING btree (id)",
        createSql: `CREATE INDEX CONCURRENTLY ${id} ON public.fixture (id)`,
      },
    ],
  }) satisfies OnlineMigrationEntry;

type RunOptions = { cwd: string; command: string; args: string[] };
const run = ({ cwd, command, args }: RunOptions) => {
  const result = spawnSync(command, args, {
    cwd,
    encoding: "utf-8",
    maxBuffer: 32 * 1024 * 1024,
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  });
  expect(result.status, result.stderr + result.stdout).toBe(0);
  return result.stdout.trim();
};

// Each exported list must be derived directly; an inline entry or appended
// spread would reintroduce a shared edit point.
const projections = (source: string) =>
  [
    ...source.matchAll(
      /export const (ONLINE_MIGRATION_INDEXES|ONLINE_MIGRATION_INDEX_CUTOVERS|ONLINE_INDEX_REPLACEMENTS|ONLINE_MIGRATION_REPAIRS|ONLINE_CONSTRAINT_VALIDATIONS)\s*(?::\s*readonly\s+\w+\[\])?\s*=\s*([^;]+);/gu,
    ),
  ].map((match) => match.at(2)?.replaceAll(/[()\s,]/gu, ""));
const isProjection = (source: string) => {
  const lists = projections(source);
  return (
    lists.length === 5 &&
    lists.every((expression) =>
      /^ONLINE_MIGRATION_ENTRIES\.flatMapentry=>entry\.type==="(indexes|cutovers|replacements|repairs|constraints)"\?entry\.values:\[\]$/u.test(
        expression ?? "",
      ),
    )
  );
};

describe("online migration entry contract", () => {
  test("legacy revisions run first, in strict order, with unique ids", () => {
    expect(ONLINE_MIGRATION_ENTRIES.length).toBeGreaterThan(0);
    const files = readdirSync(
      new URL("online-migration-entries/", import.meta.url),
    )
      .filter((name) => name.endsWith(".ts"))
      .map((name) => name.slice(0, -3))
      .toSorted();
    expect(ONLINE_MIGRATION_ENTRIES.map(({ id }) => id).toSorted()).toEqual(
      files,
    );
    expect(new Set(ONLINE_MIGRATION_ENTRIES.map(({ id }) => id)).size).toBe(
      ONLINE_MIGRATION_ENTRIES.length,
    );
    const revisions = ONLINE_MIGRATION_ENTRIES.flatMap(({ revision }) =>
      revision === undefined ? [] : [revision],
    );
    expect(
      ONLINE_MIGRATION_ENTRIES.slice(0, revisions.length).every(
        ({ revision }) => revision !== undefined,
      ),
    ).toBe(true);
    let previous = 0;
    for (const revision of revisions) {
      expect(revision).toBeGreaterThan(previous);
      previous = revision;
    }
    expect(
      orderOnlineMigrationEntries(ONLINE_MIGRATION_ENTRIES.toReversed()),
    ).toEqual(ONLINE_MIGRATION_ENTRIES);
  });

  test("a new entry runs after every legacy entry", () => {
    const fresh = fixtureEntry("a-new", stamped("00000000000000"));
    const ordered = orderOnlineMigrationEntries([
      fresh,
      ...ONLINE_MIGRATION_ENTRIES,
      fixtureEntry("z-legacy", { revision: Number.MAX_SAFE_INTEGER }),
    ]);
    const freshAt = ordered.indexOf(fresh);
    const lastLegacyAt = ordered.findLastIndex(
      ({ revision }) => revision !== undefined,
    );
    expect(ordered.at(lastLegacyAt)?.id).toBe("z-legacy");
    expect(freshAt).toBeGreaterThan(lastLegacyAt);
  });

  test("entries order by their migration, then by id, whatever the input order", () => {
    const entries = [
      fixtureEntry("b", stamped("20261207000000")),
      fixtureEntry("a", stamped("20261207000000")),
      fixtureEntry("c", stamped("20261206000000")),
      fixtureEntry("legacy", { revision: 9 }),
    ];
    for (const input of [
      entries,
      entries.toReversed(),
      [...entries.slice(1), ...entries.slice(0, 1)],
      [...entries.slice(2), ...entries.slice(0, 2)],
    ]) {
      expect(orderOnlineMigrationEntries(input).map(({ id }) => id)).toEqual([
        "legacy",
        "c",
        "a",
        "b",
      ]);
    }
  });

  test("duplicate identities and invalid order keys fail explicitly", () => {
    expect(() =>
      orderOnlineMigrationEntries([
        fixtureEntry("a", { revision: 1 }),
        fixtureEntry("a", { revision: 2 }),
      ]),
    ).toThrow("id a is not unique");
    expect(() =>
      orderOnlineMigrationEntries([
        fixtureEntry("a", stamped("20261207000000")),
        fixtureEntry("a", stamped("20261208000000")),
      ]),
    ).toThrow("id a is not unique");
    expect(() =>
      orderOnlineMigrationEntries([
        fixtureEntry("a", { revision: 1 }),
        fixtureEntry("b", { revision: 1 }),
      ]),
    ).toThrow("revision 1 is not unique");
    for (const revision of [0, -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() =>
        orderOnlineMigrationEntries([fixtureEntry("a", { revision })]),
      ).toThrow("positive integer revision");
    }
    for (const introducedBy of [
      "",
      "fixture",
      "20261207000000",
      "2026120700000_short",
      "20261207000000_Upper",
    ]) {
      expect(() =>
        orderOnlineMigrationEntries([fixtureEntry("a", { introducedBy })]),
      ).toThrow("must name the migration folder");
    }
  });

  test("the committed entry index is fresh", () => {
    run({
      cwd: root,
      command: process.execPath,
      args: ["scripts/generate-online-migration-entries.ts", "--check"],
    });
  });

  test("all lists derive from entries and refuse inline additions", () => {
    // oxlint-disable-next-line no-source-text-assertion/no-source-text-assertion -- a list written beside the entries has the same value today, so only the text tells them apart
    const source = readFileSync(
      new URL("online-migrations.ts", import.meta.url),
      "utf-8",
    );
    expect(isProjection(source)).toBe(true);
    const inline = source.replace(
      "entry.values",
      '[...entry.values, { name: "new-step" }]',
    );
    expect(inline).not.toBe(source);
    expect(isProjection(inline)).toBe(false);
  });

  // A throwaway repository holding only the registry and its generator, with
  // `baseIds` committed on `base` as frozen legacy entries.
  const baseIds = ["d", "h", "l", "p", "t", "x"];
  const createFixtureRepository = (directory: string) => {
    const db = path.join(directory, "apps/api/src/db");
    mkdirSync(path.join(db, "online-migration-entries"), { recursive: true });
    mkdirSync(path.join(directory, "apps/api/drizzle"), { recursive: true });
    mkdirSync(path.join(directory, "scripts"));
    for (const name of [
      "online-migration-registry.ts",
      "online-migration-entry.ts",
    ]) {
      copyFileSync(
        path.join(root, "apps/api/src/db", name),
        path.join(db, name),
      );
    }
    // Repo-relative literals, so the test input coverage check sees each read.
    for (const script of [
      "scripts/generate-online-migration-entries.ts",
      "scripts/online-migration-entry-registry.ts",
      "scripts/online-migration-legacy-revisions.ts",
      "scripts/check-online-migration-legacy-revisions.ts",
      "scripts/ledger-membership.ts",
    ]) {
      copyFileSync(path.join(root, script), path.join(directory, script));
    }
    const writeLedger = (ledger: unknown) =>
      writeFileSync(
        path.join(directory, "scripts/online-migration-legacy-revisions.json"),
        JSON.stringify(ledger),
      );
    writeLedger({
      revisions: Object.fromEntries(
        baseIds.map((id, index) => [id, (index + 1) * 10]),
      ),
    });
    symlinkSync(
      path.join(root, "node_modules"),
      path.join(directory, "node_modules"),
    );
    writeFileSync(path.join(directory, ".gitignore"), "node_modules\n");
    const git = (args: string[]) =>
      run({
        cwd: directory,
        command: "git",
        args: ["-c", "core.attributesFile=/dev/null", ...args],
      });
    const generateResult = () =>
      spawnSync(
        process.execPath,
        ["scripts/generate-online-migration-entries.ts"],
        { cwd: directory, encoding: "utf-8", maxBuffer: 32 * 1024 * 1024 },
      );
    const generate = () =>
      run({
        cwd: directory,
        command: process.execPath,
        args: ["scripts/generate-online-migration-entries.ts"],
      });
    const check = () =>
      run({
        cwd: directory,
        command: process.execPath,
        args: ["scripts/generate-online-migration-entries.ts", "--check"],
      });
    const write = (
      id: string,
      order: FixtureOrder,
      { migration = true }: { migration?: boolean } = {},
    ) => {
      if ("introducedBy" in order && migration) {
        const folder = path.join(
          directory,
          "apps/api/drizzle",
          order.introducedBy,
        );
        mkdirSync(folder, { recursive: true });
        writeFileSync(path.join(folder, "migration.sql"), "SELECT 1;\n");
      }
      writeSource(
        id,
        `export default ${JSON.stringify(fixtureEntry(id, order), null, 2)};\n`,
      );
    };
    const writeSource = (id: string, source: string) =>
      writeFileSync(
        path.join(db, "online-migration-entries", `${id}.ts`),
        source,
      );
    const remove = (id: string) =>
      rmSync(path.join(db, "online-migration-entries", `${id}.ts`));
    const add = (id: string, order: FixtureOrder) => {
      write(id, order);
      generate();
      check();
    };
    const commit = () => {
      git(["add", "."]);
      git([
        "-c",
        "user.name=Registry Test",
        "-c",
        "user.email=registry@example.test",
        "commit",
        "-m",
        "entry",
      ]);
    };
    git(["init", "-b", "base"]);
    for (const [index, id] of baseIds.entries()) {
      add(id, { revision: (index + 1) * 10 });
    }
    commit();
    return {
      git,
      generate,
      generateResult,
      check,
      write,
      writeSource,
      writeLedger,
      remove,
      add,
      commit,
    };
  };

  test("the generator admits only stamped new entries naming a real migration", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "online-entry-order-"));
    try {
      const { write, writeSource, generateResult, remove, add } =
        createFixtureRepository(directory);
      const expectRefused = (id: string, message: string) => {
        const result = generateResult();
        expect(result.status).toBe(1);
        expect(result.stderr).toContain(`${id}: ${message}`);
      };
      const refused = (id: string, order: FixtureOrder, message: string) => {
        write(id, order, { migration: false });
        expectRefused(id, message);
        remove(id);
      };
      refused("n", { revision: 1000 }, "new entries take no revision");
      refused(
        "n",
        stamped("20261207000000"),
        "introducedBy names 20261207000000_fixture, which is not a migration",
      );
      // The check reads the evaluated entry, whatever spells the field.
      writeSource(
        "n",
        [
          'const folder = "20261207000002_fixture";',
          'const base = { lifecycle: "pending", type: "indexes", values: [] };',
          'export default { ...base, id: "n", introducedBy: folder };',
          "",
        ].join("\n"),
      );
      expectRefused(
        "n",
        "introducedBy names 20261207000002_fixture, which is not a migration",
      );
      writeSource(
        "n",
        'export default { id: "n", lifecycle: "pending", type: "indexes", values: [] };\n',
      );
      expectRefused("n", "set introducedBy to the migration folder");
      writeSource(
        "n",
        'export default { id: "other", introducedBy: "20261207000000_fixture", lifecycle: "pending", type: "indexes", values: [] };\n',
      );
      expectRefused("n", "the entry's id must equal its file name");
      remove("n");
      add("n", stamped("20261207000000"));
      // A legacy entry keeps its revision and cannot trade it for a stamp.
      refused(
        "d",
        stamped("20261207000001"),
        "a legacy entry keeps its frozen revision 10 and sets no introducedBy",
      );
      refused(
        "d",
        { revision: 11 },
        "a legacy entry keeps its frozen revision 10 and sets no introducedBy",
      );
      writeSource(
        "d",
        'export default { id: "d", revision: 10, introducedBy: "20261207000000_fixture", lifecycle: "pending", type: "indexes", values: [] };\n',
      );
      expectRefused(
        "d",
        "a legacy entry keeps its frozen revision 10 and sets no introducedBy",
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("the legacy ledger only shrinks against its base", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "online-entry-gate-"));
    try {
      const { git, writeLedger, commit, remove } =
        createFixtureRepository(directory);
      const gate = () =>
        spawnSync(
          process.execPath,
          [
            "scripts/check-online-migration-legacy-revisions.ts",
            "--base",
            "base",
          ],
          {
            cwd: directory,
            encoding: "utf-8",
            maxBuffer: 32 * 1024 * 1024,
            env: {
              ...process.env,
              GIT_CONFIG_GLOBAL: "/dev/null",
              GIT_CONFIG_NOSYSTEM: "1",
            },
          },
        );
      const legacy: Record<string, number> = Object.fromEntries(
        baseIds.map((id, index) => [id, (index + 1) * 10]),
      );
      git(["checkout", "-b", "change"]);
      for (const [revisions, refusedEntry] of [
        [{ ...legacy, y: 90 }, "y::90"],
        [{ ...legacy, d: 11 }, "d::11"],
      ] as const) {
        writeLedger({ revisions });
        commit();
        const result = gate();
        expect(result.status, result.stdout).toBe(1);
        expect(result.stderr).toContain(refusedEntry);
      }
      const { x: dropped, ...shrunk } = legacy;
      expect(dropped).toBe(60);
      writeLedger({ revisions: shrunk });
      commit();
      // An id leaves the ledger only with its entry: a surviving entry that
      // lost its revision would leave its frozen place in the order.
      const surviving = gate();
      expect(surviving.status, surviving.stdout).toBe(1);
      expect(surviving.stderr).toContain("only with its entry");
      expect(surviving.stderr).toContain("  x");
      remove("x");
      commit();
      const result = gate();
      expect(result.status, result.stderr).toBe(0);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("the generator refuses a malformed legacy ledger", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "online-entry-ledger-"));
    try {
      const { writeLedger, generateResult } =
        createFixtureRepository(directory);
      for (const [ledger, message] of [
        [{ ids: baseIds }, 'must hold a "revisions" object'],
        [{ revisions: { d: "10" } }, "d must map to a positive integer"],
        [{ revisions: { d: 0 } }, "d must map to a positive integer"],
      ] as const) {
        writeLedger(ledger);
        const result = generateResult();
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain(message);
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test.each([
    { placement: "separated", left: "a", right: "z", mergeStatus: 0 },
    { placement: "adjacent", left: "y", right: "z", mergeStatus: 1 },
  ])(
    "$placement additions retain both entries after merging or regeneration",
    ({ left, right, mergeStatus }) => {
      const directory = mkdtempSync(path.join(tmpdir(), "online-entry-merge-"));
      try {
        const { git, generate, check, add, commit } =
          createFixtureRepository(directory);
        git(["checkout", "-b", "left"]);
        add(left, stamped("20261202000000"));
        commit();
        git(["checkout", "-b", "right", "base"]);
        add(right, stamped("20261201000000"));
        commit();
        const merge = spawnSync(
          "git",
          [
            "-c",
            "core.attributesFile=/dev/null",
            "merge-tree",
            "--write-tree",
            "left",
            "right",
          ],
          {
            cwd: directory,
            encoding: "utf-8",
            maxBuffer: 32 * 1024 * 1024,
            env: {
              ...process.env,
              GIT_CONFIG_GLOBAL: "/dev/null",
              GIT_CONFIG_NOSYSTEM: "1",
            },
          },
        );
        expect(merge.status, merge.stderr + merge.stdout).toBe(mergeStatus);
        const tree = merge.stdout.split("\n").at(0);
        expect(tree).toMatch(/^[a-f0-9]{40}$/u);
        if (!tree) {
          throw new TypeError("merge-tree returned no tree");
        }
        git(["read-tree", "--reset", "-u", tree]);
        if (mergeStatus === 1) {
          expect(merge.stdout).toContain("CONFLICT (content)");
          expect(merge.stdout).toContain("online-migration-entries.gen.ts");
          const stale = spawnSync(
            process.execPath,
            ["scripts/generate-online-migration-entries.ts", "--check"],
            { cwd: directory, encoding: "utf-8", maxBuffer: 32 * 1024 * 1024 },
          );
          expect(stale.status).toBe(1);
          expect(stale.stderr).toContain(
            "Online migration entry index is stale",
          );
          generate();
        }
        check();
        const loaded = run({
          cwd: directory,
          command: process.execPath,
          args: [
            "-e",
            'import { ONLINE_MIGRATION_ENTRIES } from "./apps/api/src/db/online-migration-registry.ts"; console.log(JSON.stringify(ONLINE_MIGRATION_ENTRIES.map(({id}) => id)))',
          ],
        });
        expect(JSON.parse(loaded)).toEqual([...baseIds, right, left]);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  test("the registry states what an entry evaluates to, however it is written", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "online-entry-forms-"));
    try {
      const { write, writeSource, remove, generate, generateResult, check } =
        createFixtureRepository(directory);
      const db = path.join(directory, "apps/api/src/db");
      const order = stamped("20261207000000");
      const index = {
        name: "a_idx",
        tableName: "fixture",
        isUnique: false,
        definitionBody: "ON public.fixture USING btree (id)",
      };
      const writeShared = (definition: typeof index) =>
        writeFileSync(
          path.join(db, "shared.ts"),
          [
            `export const INDEX = ${JSON.stringify({ introducedBy: "fixture", ...definition })};`,
            "export const INDEXES = [INDEX];",
            "export const BY_NAME = { a: INDEX };",
            'export const TYPE = "indexes";',
            "export const build = (name: string) => ({ ...INDEX, name });",
            "export default INDEX;",
            "",
          ].join("\n"),
        );
      writeShared(index);
      const entry = (id: string, values: string, type = '"indexes"') =>
        `{ id: "${id}", introducedBy: "${order.introducedBy}", lifecycle: "pending", type: ${type}, values: ${values} }`;
      const forms: Record<string, (id: string) => string> = {
        "form-literal": (id) =>
          `export default ${entry(id, JSON.stringify([index]))};`,
        "form-property-order": (id) =>
          `export default { values: [{ definitionBody: 'ON public.fixture USING btree (id)', isUnique: !true, tableName: \`fixture\`, name: 'a_idx' }], type: 'indexes', lifecycle: 'pending', introducedBy: '${order.introducedBy}', id: '${id}' };`,
        "form-helper-call": (id) =>
          `import { build } from "../shared"; export default ${entry(id, '[build("a_idx" as const)]')};`,
        "form-spread-import": (id) =>
          `import { INDEXES } from "../shared"; export default ${entry(id, "[...INDEXES]")};`,
        "form-called-function": (id) =>
          `import { INDEX } from "../shared"; export default ${entry(id, "(() => [INDEX])()")};`,
        "form-member-access": (id) =>
          `import { BY_NAME } from "../shared"; let held = BY_NAME; export default ${entry(id, '[held.a, ...[]].map((built) => ({ ...built, name: "a_idx" }))')};`,
        "form-namespace": (id) =>
          `import * as shared from "../shared"; export default ${entry(id, "[shared.INDEX]", "shared.TYPE")};`,
        "form-default-import": (id) =>
          `import shared from "../shared"; export default Object.freeze(${entry(id, "[{ ...shared }]")});`,
        "form-exported-name": (id) =>
          `import { INDEX } from "../shared"; const entry = ${entry(id, "[INDEX]")}; export { entry as default };`,
      };
      // Creates the migration folder every form names.
      write("form-literal", order);
      for (const [id, source] of Object.entries(forms)) {
        writeSource(id, `${source(id)}\n`);
      }
      generate();
      check();
      const registered = (): unknown[] => {
        const registry: unknown = JSON.parse(
          readFileSync(
            path.join(db, "online-migration-entries.gen.json"),
            "utf-8",
          ),
        );
        return Array.isArray(registry)
          ? registry.filter(
              (candidate: { id: string }) => candidate.id in forms,
            )
          : [];
      };
      const expected = (ids: string[], definition: typeof index) =>
        ids.toSorted().map((id) => ({
          id,
          lifecycle: "pending",
          type: "indexes",
          indexes: [definition],
        }));
      expect(registered()).toEqual(expected(Object.keys(forms), index));

      // A definition changed in a shared module leaves the registry stale,
      // although no entry module changed.
      writeShared({ ...index, isUnique: true });
      expect(check).toThrow("Online migration entry registry is stale");
      generate();
      check();
      const written = new Set(["form-literal", "form-property-order"]);
      expect(registered()).toEqual(
        Object.keys(forms)
          .toSorted()
          .flatMap((id) =>
            expected([id], { ...index, isUnique: !written.has(id) }),
          ),
      );

      write("form-refused", order);
      writeSource(
        "form-refused",
        `export default ${entry("form-refused", '[{ name: "a_idx" }]')};\n`,
      );
      const refused = generateResult();
      expect(refused.status).toBe(1);
      expect(refused.stderr).toContain(
        "form-refused: the entry cannot be registered: values.0.",
      );
      remove("form-refused");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("online entry lifecycles", () => {
  const indexLifecycles = new Map<string, OnlineLifecycle>(
    ONLINE_MIGRATION_ENTRIES.flatMap((entry) =>
      entry.type === "indexes"
        ? entry.values.map(({ name }) => [name, entry.lifecycle] as const)
        : [],
    ),
  );

  // The entry type admits an empty replacement list without a table; the
  // runner could not tell where such an index lives, so none may ship.
  test("every index retirement resolves its table", () => {
    for (const replacement of ONLINE_INDEX_REPLACEMENTS) {
      expect(replacementTableName(replacement)).toEqual(expect.any(String));
    }
    expect(() =>
      replacementTableName({
        introducedBy: "20261209122109_case_law_unread_index_retirement",
        legacyName: "case_law_decisions_example_idx",
        replacementNames: [],
      }),
    ).toThrow("names no replacement and no table");
  });

  // The online phase drops a retired index; a schema that still declares it
  // would have the next generated migration build it again, and a
  // maintenance unit that still names it would refuse on the missing index.
  test("no retired index is still declared or maintained", () => {
    const retired = new Set(
      ONLINE_INDEX_REPLACEMENTS.map(({ legacyName }) => legacyName),
    );
    const declared = Object.values(schema)
      .filter((value) => is(value, PgTable))
      .flatMap((table) =>
        getTableConfig(table).indexes.map(({ config }) => config.name),
      );
    expect(declared.length).toBeGreaterThan(0);
    expect(
      declared.filter((name) => name !== undefined && retired.has(name)),
    ).toEqual([]);
    expect(
      SPACE_RECLAIM_INDEXES.filter(({ name }) => retired.has(name)),
    ).toEqual([]);
  });

  test("every entry is pending or finalized", () => {
    const lifecycles: readonly string[] = Object.values(ONLINE_LIFECYCLE);
    expect(
      ONLINE_MIGRATION_ENTRIES.filter(
        ({ lifecycle }) => !lifecycles.includes(lifecycle),
      ).map(({ id }) => id),
    ).toEqual([]);
  });

  /**
   * A repair of an earlier migration can need no index of a later one, so a
   * declared order never closes a circle; and a run that builds only
   * finalized entries has to find the repair among them.
   */
  const requiredRepairProblem = (
    index: OnlineMigrationEntry,
    repair: OnlineMigrationEntry,
  ): string | undefined => {
    const [first] = orderOnlineMigrationEntries([index, repair]);
    // Entries older than the folder names have none, only a revision.
    const inOneMigration =
      repair.introducedBy !== undefined &&
      repair.introducedBy === index.introducedBy;
    if (first !== repair || inOneMigration) {
      return `${index.id} needs ${repair.id}, which is not from an earlier migration`;
    }
    return index.lifecycle === ONLINE_LIFECYCLE.finalized &&
      repair.lifecycle === ONLINE_LIFECYCLE.pending
      ? `${index.id} is finalized before ${repair.id}`
      : undefined;
  };

  test("an index waits only for an earlier repair, finalized no later than itself", () => {
    const problems = ONLINE_MIGRATION_ENTRIES.flatMap((entry) => {
      if (entry.type !== "indexes" || entry.requiredRepair === undefined) {
        return [];
      }
      const id = entry.requiredRepair;
      const repair = ONLINE_MIGRATION_ENTRIES.find(
        (other) => other.id.replaceAll("-", "_") === id,
      );
      if (repair === undefined) {
        return [`${entry.id} needs ${id}, which is not registered`];
      }
      // Rows refuse only a unique index, and repairs walk the others.
      if (!entry.values.every(({ isUnique }) => isUnique)) {
        return [`${entry.id} needs ${id}, but is not unique`];
      }
      const problem = requiredRepairProblem(entry, repair);
      return problem === undefined ? [] : [problem];
    });
    expect(problems).toEqual([]);
  });

  test("a later, equal or unfinished repair is refused", () => {
    const repair = (order: FixtureOrder, lifecycle: OnlineLifecycle) =>
      ({
        id: "repairs-fixture",
        ...order,
        lifecycle,
        type: "repairs",
        values: [],
      }) satisfies OnlineMigrationEntry;
    const index = fixtureEntry("indexes-fixture", stamped("20261207000000"));
    const finalizedIndex = {
      ...index,
      lifecycle: ONLINE_LIFECYCLE.finalized,
    } satisfies OnlineMigrationEntry;
    const { pending, finalized } = ONLINE_LIFECYCLE;
    const earlier = stamped("20261206000000");
    expect(requiredRepairProblem(index, repair(earlier, pending))).toBe(
      undefined,
    );
    expect(requiredRepairProblem(index, repair({ revision: 1 }, pending))).toBe(
      undefined,
    );
    expect(
      requiredRepairProblem(finalizedIndex, repair(earlier, finalized)),
    ).toBe(undefined);
    for (const stamp of ["20261207000000", "20261208000000"]) {
      expect(
        requiredRepairProblem(index, repair(stamped(stamp), finalized)),
      ).toContain("not from an earlier migration");
    }
    const legacyIndex = fixtureEntry("indexes-fixture", { revision: 2 });
    expect(
      requiredRepairProblem(legacyIndex, repair({ revision: 1 }, pending)),
    ).toBe(undefined);
    expect(
      requiredRepairProblem(legacyIndex, repair({ revision: 3 }, pending)),
    ).toContain("not from an earlier migration");
    expect(
      requiredRepairProblem(finalizedIndex, repair(earlier, pending)),
    ).toContain("finalized before");
  });

  // A finalized retirement runs in every migrate; it drops the legacy index
  // only once its replacements exist, so those must be built there too.
  test("a finalized replacement retires an index only for finalized replacements", () => {
    const violations = ONLINE_MIGRATION_ENTRIES.flatMap((entry) =>
      entry.type === "replacements" &&
      entry.lifecycle === ONLINE_LIFECYCLE.finalized
        ? entry.values.flatMap(({ legacyName, replacementNames }) =>
            replacementNames
              .filter(
                (name) =>
                  indexLifecycles.get(name) === ONLINE_LIFECYCLE.pending,
              )
              .map((name) => `${entry.id}: ${legacyName} -> ${name}`),
          )
        : [],
    );
    expect(violations).toEqual([]);
  });
});
