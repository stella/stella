import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { CODE_CHECK_LEGS } from "./code-quality-partition";
import {
  findResultWorkspaceConfigs,
  isImportGraphPath,
  isProductSourcePath,
  parseResultConsumptionArgs,
  partitionResultProjects,
  scanResultConsumption,
} from "./result-consumption";
import { locator } from "./syntax-tree";
import { createProgram } from "./typescript-program";

test("generated modules link importers to a change but are not scanned", () => {
  for (const file of [
    "apps/web/src/routeTree.gen.ts",
    "packages/api-contract/src/generated/client.ts",
    "apps/web/src/env.d.ts",
  ]) {
    expect([isImportGraphPath(file), isProductSourcePath(file)]).toEqual([
      true,
      false,
    ]);
  }
  expect([
    isImportGraphPath("apps/api/src/handlers/read.ts"),
    isProductSourcePath("apps/api/src/handlers/read.ts"),
  ]).toEqual([true, true]);
  for (const file of [
    "apps/api/src/handlers/read.test.ts",
    "apps/api/src/node_modules/x/index.ts",
  ]) {
    expect(isImportGraphPath(file)).toBe(false);
  }
});

const createFixtureDirectory = (prefix: string) => {
  const root = path.join(import.meta.dir, "../.cache/result-consumption");
  mkdirSync(root, { recursive: true });
  return mkdtempSync(path.join(root, prefix));
};

const createFixtureProgram = async (
  source: string,
  relativeFile = "packages/example/src/fixture.ts",
) => {
  const directory = createFixtureDirectory("result-test-");
  const file = path.join(directory, relativeFile);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, source);
  const opened = await createProgram({
    rootNames: [file],
    compilerOptions: {
      module: "preserve",
      moduleResolution: "bundler",
      skipLibCheck: true,
      strict: true,
      target: "esnext",
    },
  });
  return { directory, opened };
};

const scanFixture = async (source: string, relativeFile?: string) => {
  const { directory, opened } = await createFixtureProgram(
    source,
    relativeFile,
  );
  try {
    return await scanResultConsumption({
      ...opened,
      repositoryRoot: directory,
    });
  } finally {
    await opened.close();
    rmSync(directory, { force: true, recursive: true });
  }
};

const diagnosticLocations = (
  diagnostics: readonly {
    readonly column: number;
    readonly line: number;
  }[],
): string[] => diagnostics.map(({ column, line }) => `${line}:${column}`);

const sourceLocations = (
  source: string,
  producerSuffixes: string[],
): string[] => {
  const locate = locator(source);
  let searchFrom = 0;
  return producerSuffixes.map((suffix) => {
    const index = source.indexOf(suffix, searchFrom);
    expect(index).toBeGreaterThanOrEqual(0);
    searchFrom = index + 1;
    const { line, column } = locate(index);
    return `${line}:${column}`;
  });
};

describe("Result consumption guard", () => {
  test("partitions every discovered project into exactly one leg", () => {
    const repositoryRoot = path.resolve(import.meta.dir, "../../..");
    const projects = findResultWorkspaceConfigs(repositoryRoot);
    expect(projects.size).toBeGreaterThan(0);
    const partitioned = CODE_CHECK_LEGS.flatMap((leg) => [
      ...partitionResultProjects({ projects, repositoryRoot, leg }),
    ]);
    expect(partitioned.length).toBe(projects.size);
    expect(new Map(partitioned)).toEqual(projects);
    expect(new Set(partitioned.map(([config]) => config)).size).toBe(
      projects.size,
    );
  });

  test("partitions changed projects without changing their root-name filters", () => {
    const repositoryRoot = path.resolve(import.meta.dir, "../../..");
    const roots = [
      "apps/api",
      "apps/api/scripts",
      "apps/web",
      "packages/scripts",
      "packages/new-unassigned-workspace",
      "scripts",
      "apps/api-like-new-workspace",
    ];
    const projects = new Map(
      roots.map((root) => [
        path.join(repositoryRoot, root, "tsconfig.json"),
        [path.join(repositoryRoot, root, "src/changed.ts")],
      ]),
    );
    const originalEntries = [...projects];
    const partitioned = CODE_CHECK_LEGS.flatMap((leg) => [
      ...partitionResultProjects({ projects, repositoryRoot, leg }),
    ]);
    expect(partitioned.length).toBe(projects.size);
    expect(new Map(partitioned)).toEqual(projects);
    expect([...projects]).toEqual(originalEntries);
    for (const [config, rootNames] of partitioned) {
      expect(rootNames).toBe(projects.get(config));
    }
    const rest = partitionResultProjects({
      projects,
      repositoryRoot,
      leg: "rest",
    });
    for (const root of [
      "packages/new-unassigned-workspace",
      "apps/api-like-new-workspace",
      "scripts",
    ]) {
      expect(rest.has(path.join(repositoryRoot, root, "tsconfig.json"))).toBe(
        true,
      );
    }
  });

  test("accepts each leg without changing discovery mode or its base", () => {
    const modes = [["--all"], ["--base", "refs/heads/example"]];
    for (const args of modes) {
      const unsplit = parseResultConsumptionArgs(args);
      expect(Object.hasOwn(unsplit, "leg")).toBe(false);
      for (const leg of CODE_CHECK_LEGS) {
        expect(parseResultConsumptionArgs([...args, "--leg", leg])).toEqual({
          ...unsplit,
          leg,
        });
      }
    }
    expect(parseResultConsumptionArgs(["--all"])).toEqual({ mode: "all" });
    expect(
      parseResultConsumptionArgs(["--base", "refs/heads/example"]),
    ).toEqual({ mode: "changed", base: "refs/heads/example" });
    expect(Object.hasOwn(parseResultConsumptionArgs([]), "leg")).toBe(false);
    expect(
      parseResultConsumptionArgs(["--without-importers", "--base", "main"]),
    ).toEqual({ mode: "changed", base: "main", withoutImporters: true });
    expect(() =>
      parseResultConsumptionArgs(["--all", "--without-importers"]),
    ).toThrow("--without-importers");
  });

  test("partition legs preserve all changed-file diagnostics exactly once", async () => {
    const directory = createFixtureDirectory("result-test-");
    const relativeFiles = [
      "apps/api/src/changed.ts",
      "apps/web/src/changed.ts",
      "scripts/changed.ts",
      "packages/new-workspace/src/unchanged.ts",
    ];
    const files = relativeFiles.map((file) => path.join(directory, file));
    let opened: Awaited<ReturnType<typeof createProgram>> | undefined;
    try {
      for (const file of files) {
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(
          file,
          'import { Result } from "better-result";\nResult.ok(1);\n',
        );
      }
      writeFileSync(
        path.join(directory, "apps/api/src/changed.ts"),
        'import "../../../packages/new-workspace/src/unchanged";\nimport { Result } from "better-result";\nResult.ok(1);\n',
      );
      opened = await createProgram({
        rootNames: files.slice(0, 3),
        compilerOptions: {
          module: "preserve",
          moduleResolution: "bundler",
          skipLibCheck: true,
          strict: true,
          target: "esnext",
        },
      });
      const projects = new Map(
        files
          .slice(0, 3)
          .map((file) => [
            path.join(
              file.endsWith(`${path.sep}scripts${path.sep}changed.ts`)
                ? path.dirname(file)
                : path.dirname(path.dirname(file)),
              "tsconfig.json",
            ),
            [file],
          ]),
      );
      const activeProgram = opened;
      const scan = async (sourceFiles: ReadonlySet<string>) =>
        await scanResultConsumption({
          ...activeProgram,
          repositoryRoot: directory,
          sourceFiles,
        });
      const unsplit = await scan(new Set(files.slice(0, 3)));
      expect(unsplit.length).toBe(3);
      expect((await scan(new Set(files))).length).toBe(4);
      const partitioned = [];
      for (const leg of CODE_CHECK_LEGS) {
        for (const rootNames of partitionResultProjects({
          projects,
          repositoryRoot: directory,
          leg,
        }).values()) {
          partitioned.push(...(await scan(new Set(rootNames))));
        }
      }
      const byFile = (
        left: (typeof unsplit)[number],
        right: (typeof unsplit)[number],
      ) => left.file.localeCompare(right.file);
      expect(partitioned.toSorted(byFile)).toEqual(unsplit.toSorted(byFile));
    } finally {
      await opened?.close();
      rmSync(directory, { force: true, recursive: true });
    }
  });

  test("rejects missing and invalid leg values before discovery", () => {
    for (const args of [
      ["--leg"],
      ["--leg", "unknown"],
      ["--all", "--leg", "unknown"],
      ["--leg", "--all"],
    ]) {
      expect(() => parseResultConsumptionArgs(args)).toThrow(
        "--leg requires api, web or rest",
      );
    }
  });

  test("discovers source, root-script, and app-script projects", () => {
    const repositoryRoot = path.resolve(import.meta.dir, "../../..");
    const configs = findResultWorkspaceConfigs(repositoryRoot);

    expect(
      configs.has(path.join(repositoryRoot, "scripts/tsconfig.json")),
    ).toBe(true);
    expect(
      configs.has(path.join(repositoryRoot, "apps/api/tsconfig.json")),
    ).toBe(true);
    expect(
      configs.has(path.join(repositoryRoot, "apps/api/scripts/tsconfig.json")),
    ).toBe(true);
    expect(
      configs.has(path.join(repositoryRoot, "apps/landing/tsconfig.json")),
    ).toBe(true);
    expect(
      configs.has(path.join(repositoryRoot, "apps/web/tsconfig.json")),
    ).toBe(true);
    expect(
      configs.has(path.join(repositoryRoot, "packages/cli/tsconfig.json")),
    ).toBe(true);
  });

  test("discovers wrapper-only package script projects", () => {
    const repositoryRoot = createFixtureDirectory("result-discovery-test-");
    const scriptsDirectory = path.join(
      repositoryRoot,
      "packages/example/scripts",
    );
    const unconfiguredScriptsDirectory = path.join(
      repositoryRoot,
      "packages/unconfigured/scripts",
    );
    try {
      mkdirSync(scriptsDirectory, { recursive: true });
      mkdirSync(unconfiguredScriptsDirectory, { recursive: true });
      writeFileSync(
        path.join(scriptsDirectory, "fixture.ts"),
        'import { runWrappedOperation } from "../src/wrapper";\nvoid runWrappedOperation;\n',
      );
      writeFileSync(
        path.join(unconfiguredScriptsDirectory, "fixture.ts"),
        'import { runWrappedOperation } from "../src/wrapper";\nvoid runWrappedOperation;\n',
      );
      writeFileSync(path.join(scriptsDirectory, "tsconfig.json"), "{}");

      const configs = findResultWorkspaceConfigs(repositoryRoot);

      expect(configs.has(path.join(scriptsDirectory, "tsconfig.json"))).toBe(
        true,
      );
      expect(
        configs.has(path.join(unconfiguredScriptsDirectory, "tsconfig.json")),
      ).toBe(false);
    } finally {
      rmSync(repositoryRoot, { force: true, recursive: true });
    }
  });

  test("detects discarded Results through aliases, wrappers, and chains", async () => {
    const source = `
      import { Result, type Result as BetterResult } from "better-result";

      const parse = (): BetterResult<number, string> => Result.ok(1);
      const parseAlias = parse;
      const parseWrapper = (): BetterResult<number, string> => parseAlias();
      const asyncWrapper = async (): Promise<BetterResult<number, string>> =>
        parseWrapper();
      declare const decoratedResult: () => BetterResult<number, string> & {
        readonly source: "fixture";
      };

      parseAlias(); // discarded alias invocation
      parseWrapper(); // discarded wrapper invocation
      asyncWrapper();
      decoratedResult();
      parse().map((value) => value + 1);
      [parse(), decoratedResult()];
      await Promise.all([asyncWrapper(), Promise.resolve(parse())]);
      await Promise.allSettled([asyncWrapper(), Promise.resolve(parse())]);
    `;
    const diagnostics = await scanFixture(source);

    const expectedProducers = [
      "parseAlias(); // discarded alias invocation",
      "parseWrapper(); // discarded wrapper invocation",
      "asyncWrapper();",
      "decoratedResult();",
      "parse().map((value) => value + 1);",
      "parse(), decoratedResult()];",
      "decoratedResult()];",
      "await Promise.all([asyncWrapper(), Promise.resolve(parse())]);",
      "await Promise.allSettled([asyncWrapper(), Promise.resolve(parse())]);",
    ];
    expect(diagnosticLocations(diagnostics)).toEqual(
      sourceLocations(source, expectedProducers),
    );
  });

  test("detects Results nested in discarded statement containers", async () => {
    const source = `
      import { Result, type Result as BetterResult } from "better-result";

      const parse = (): BetterResult<number, string> => Result.ok(1);
      const asyncWrapper = async (): Promise<BetterResult<number, string>> =>
        parse();
      declare const consume: (value: unknown) => void;

      ({ direct: parse(), nested: { result: asyncWrapper() }, list: [parse()] });
      ({ result: parse(), other: 0 }).other;
      [asyncWrapper(), 0][1];
      [0, parse()][1];
      ({ result: parse(), run: () => undefined }).run();
      [asyncWrapper(), () => undefined][1]();
      const retainedSelection = ({ result: parse(), other: 0 }).other;
      const retainedIndexSelection = [asyncWrapper(), 0][1];
      const retainedAtSelection = [parse(), asyncWrapper()].at(0);
      const retainedStringSelection = [parse(), asyncWrapper()]["0"];
      declare const dynamicIndex: number;
      const dynamicAtSelection = [parse(), asyncWrapper()].at(dynamicIndex);
      const held = { result: parse() };
      held.result;
      true && parse();
      parse() && consume("cleanup");
      false || parse();
      undefined ?? parse();
      true ? void parse() : undefined;
      false ? undefined : parse();
      parse() ? undefined : undefined;
      (parse(), "statement tail");
      const retainedTail = (parse(), "assigned tail");
      \`discarded interpolation: \${parse()}\`;

      const retainedObject = { result: parse() };
      const retainedTemplate = \`retained interpolation: \${parse()}\`;
      const retainedFinal = (0, parse());
      consume({ result: parse() });
      ({ run: consume }).run(parse());
      void retainedTail;
      consume(retainedObject);
      consume(retainedTemplate);
      consume(retainedFinal);
      consume(retainedSelection);
      consume(retainedIndexSelection);
      consume(retainedAtSelection);
      consume(retainedStringSelection);
      consume(dynamicAtSelection);
    `;
    const diagnostics = await scanFixture(source);

    const expectedProducers = [
      "parse(), nested: { result: asyncWrapper() }, list: [parse()] });",
      "asyncWrapper() }, list: [parse()] });",
      "parse()] });",
      "parse(), other: 0 }).other;",
      "asyncWrapper(), 0][1];",
      "parse()][1];",
      "parse(), run: () => undefined }).run();",
      "asyncWrapper(), () => undefined][1]();",
      "parse(), other: 0 }).other;",
      "asyncWrapper(), 0][1];",
      "asyncWrapper()].at(0);",
      'asyncWrapper()]["0"];',
      "parse(), asyncWrapper()].at(dynamicIndex);",
      "asyncWrapper()].at(dynamicIndex);",
      "held.result;",
      "parse();",
      'parse() && consume("cleanup");',
      "parse();",
      "parse();",
      "parse() : undefined;",
      "parse();",
      "parse() ? undefined : undefined;",
      'parse(), "statement tail");',
      'parse(), "assigned tail");',
      "parse()}`;",
    ];
    expect(diagnosticLocations(diagnostics)).toEqual(
      sourceLocations(source, expectedProducers),
    );
  });

  test.each([
    "scripts/fixture.ts",
    "apps/example/scripts/fixture.ts",
    "packages/example/scripts/fixture.ts",
    "apps/example/src/fixture.ts",
    "packages/example/src/fixture.ts",
  ])("scans production path %s", async (relativeFile) => {
    const diagnostics = await scanFixture(
      `
        import { Result, type Result as BetterResult } from "better-result";
        declare const parse: () => BetterResult<number, string>;
        parse();
        void Result;
      `,
      relativeFile,
    );

    expect(diagnostics.map(({ rule }) => rule)).toEqual(["unused-result"]);
  });

  test.each([
    "scripts/fixture.test.ts",
    "scripts/generated/fixture.ts",
    "apps/example/scripts/fixture.gen.ts",
    "apps/example/scripts/node_modules/library/fixture.ts",
    "apps/example/src/__tests__/fixture.ts",
  ])("excludes non-production path %s", async (relativeFile) => {
    const diagnostics = await scanFixture(
      `
        import { Result, type Result as BetterResult } from "better-result";
        declare const parse: () => BetterResult<number, string>;
        parse();
        void Result;
      `,
      relativeFile,
    );

    expect(diagnostics).toEqual([]);
  });

  test("ignores callee-name and structural Result lookalikes", async () => {
    const diagnostics = await scanFixture(`
      const Result = {
        gen: (operation: () => unknown): unknown => operation(),
      };
      const safeDb = (operation: () => unknown): unknown => operation();

      class Ok<T> {
        readonly status = "ok" as const;
        constructor(readonly value: T) {}
      }
      class Err<E> {
        readonly status = "error" as const;
        constructor(readonly error: E) {}
      }
      type StructuralResult<T, E> =
        | { readonly status: "ok"; readonly value: T }
        | { readonly status: "error"; readonly error: E };

      const localOk = (): Ok<number> => new Ok(1);
      const localErr = (): Err<string> => new Err("failed");
      const structural = (): StructuralResult<number, string> => ({
        status: "ok",
        value: 1,
      });

      Result.gen(() => 1);
      safeDb(() => 1);
      localOk();
      localErr();
      structural();
      ({ ok: localOk(), err: localErr(), structural: structural() });
      ({ structural: structural(), other: 0 }).other;
      [structural(), 0][1];
      ({ structural: structural(), run: () => undefined }).run();
      [Promise.resolve(structural()), () => undefined][1]();
      ({ run: safeDb }).run(structural);
      true && structural();
      structural() && safeDb(() => 1);
      false || structural();
      undefined ?? structural();
      (localOk(), "statement tail");
      \`discarded interpolation: \${structural()}\`;
      [structural(), Promise.resolve(structural())];
      await Promise.all([Promise.resolve(structural())]);
      await Promise.allSettled([Promise.resolve(structural())]);
    `);

    expect(diagnostics).toEqual([]);
  });

  test("requires Better Result provenance and discriminants together", async () => {
    const diagnostics = await scanFixture(`
      import { Result, type Result as BetterResult } from "better-result";

      type StatusOnly = Pick<BetterResult<number, string>, "status">;
      declare const statusOnly: () => StatusOnly;
      declare const realResult: () => BetterResult<number, string>;

      statusOnly();
      realResult();
      void Result;
    `);

    expect(diagnostics.map(({ rule }) => rule)).toEqual(["unused-result"]);
  });

  test("detects discarded awaited and nullable Results", async () => {
    const diagnostics = await scanFixture(`
      import { Result, type Result as BetterResult } from "better-result";

      const load = async (): Promise<BetterResult<number, string>> => Result.ok(1);
      const optional = (): BetterResult<number, string> | undefined => Result.ok(1);

      async function run() {
        await load();
        optional();
      }
      void run;
    `);

    expect(diagnostics.map(({ rule }) => rule)).toEqual([
      "unused-result",
      "unused-result",
    ]);
  });

  test("accepts Results that are returned, assigned, or matched", async () => {
    const diagnostics = await scanFixture(`
      import { Result, type Result as BetterResult } from "better-result";

      const parse = (): BetterResult<number, string> => Result.ok(1);
      let assigned = parse();
      assigned = parse();
      const forwarded = (): BetterResult<number, string> => parse();
      const selected = ({ result: parse() }).result;
      const stringSelected = [parse()]["0"];
      const atSelected = [parse()].at(0);
      const negativeAtSelected = [0, parse()].at(-1);
      [parse()].forEach((result) =>
        result.match({ ok: () => undefined, err: () => undefined }),
      );
      [parse()].forEach((result) => {
        result.match({ ok: () => undefined, err: () => undefined });
      });
      parse().match({ ok: () => undefined, err: () => undefined });
      selected.match({ ok: () => undefined, err: () => undefined });
      stringSelected.match({ ok: () => undefined, err: () => undefined });
      atSelected?.match({ ok: () => undefined, err: () => undefined });
      negativeAtSelected?.match({ ok: () => undefined, err: () => undefined });
    `);

    expect(diagnostics).toEqual([]);
  });

  test("requires collection callbacks to consume their Result element", async () => {
    const diagnostics = await scanFixture(`
      import { Result, type Result as BetterResult } from "better-result";

      const parse = (): BetterResult<number, string> => Result.ok(1);

      [parse()].forEach(() => undefined);
      [parse()].map((result) => result);
      [parse()].forEach((result) => {
        const later = () =>
          result.match({ ok: () => undefined, err: () => undefined });
        void later;
      });
      [parse()].forEach((result) =>
        true
          ? result.match({ ok: () => undefined, err: () => undefined })
          : undefined,
      );
    `);

    expect(diagnostics.map(({ rule }) => rule)).toEqual([
      "unused-result",
      "unused-result",
      "unused-result",
      "unused-result",
      "unused-result",
    ]);
  });

  test("does not treat reducers as proof that every Result is consumed", async () => {
    const source = `
      import { Result, type Result as BetterResult } from "better-result";

      const parse = (): BetterResult<number, string> => Result.ok(1);
      const held = [
        parse(), // initial accumulator Result
        parse(), // element Result
      ].reduce((accumulator, result) => {
        result.match({ ok: () => undefined, err: () => undefined });
        return result;
      });
      held.match({ ok: () => undefined, err: () => undefined });
    `;

    const diagnostics = await scanFixture(source);

    expect(diagnosticLocations(diagnostics)).toEqual(
      sourceLocations(source, [
        "parse(), // initial accumulator Result",
        "parse(), // element Result",
      ]),
    );
  });

  test("preserves Results selected through static object spreads", async () => {
    const source = `
      import { Result, type Result as BetterResult } from "better-result";

      const parse = (): BetterResult<number, string> => Result.ok(1);
      const parseDiscarded = (): BetterResult<number, string> => Result.ok(2);
      const held = ({
        ...{ result: parse(), discarded: parseDiscarded() },
      }).result;
      held.match({ ok: () => undefined, err: () => undefined });
    `;

    const diagnostics = await scanFixture(source);

    expect(diagnosticLocations(diagnostics)).toEqual(
      sourceLocations(source, ["parseDiscarded()"]),
    );
  });

  test("requires invariant messages only on better-result unwrap calls", async () => {
    const diagnostics = await scanFixture(`
      import { Result, type Result as BetterResult } from "better-result";

      const parse = (): BetterResult<number, string> => Result.ok(1);
      parse().unwrap();
      Result.unwrap(parse());
      const message = "dynamic messages hide the invariant at the call site";
      parse().unwrap(message);
      parse().unwrap("parser result was checked above");
      Result.unwrap(parse(), "parser result was checked above");

      const unrelated = { unwrap: () => 1 };
      unrelated.unwrap();
    `);

    expect(diagnostics.map(({ rule }) => rule)).toEqual([
      "result-unwrap-requires-message",
      "result-unwrap-requires-message",
      "result-unwrap-requires-message",
    ]);
  });
});
