import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import {
  planTestRuns,
  runCoversFile,
  SUITE_PARTS,
  webTestFilesIn,
  withJunitReport,
} from "./test-run-plan";
import type { PathKind } from "./test-run-plan";

const PACKAGE_ROOT = path.resolve(import.meta.dir, "..");

const ON_DISK: Readonly<Record<string, PathKind>> = {
  "src/features/avt/verdict.test.ts": "file",
  "./src/lib/format.test.ts": "file",
  "src/components/editor.dom.test.tsx": "file",
  "e2e/unit/network-metrics.test.ts": "file",
  "src/features/avt": "directory",
  scripts: "directory",
  "/repo/apps/web/e2e/unit/deferred-cleanup.test.ts": "file",
  "C:\\repo\\apps\\web\\src\\lib\\format.test.ts": "file",
};

const DIRECTORY_FILES: Readonly<Record<string, readonly string[]>> = {
  "src/features/avt": [
    "src/features/avt/verdict.test.ts",
    "src/features/avt/claim-review.logic.test.ts",
  ],
};

const planWithMissing = (
  argv: readonly string[],
  packageRoot = "/repo/apps/web",
) =>
  planTestRuns({
    argv,
    packageRoot,
    pathKind: (arg) => ON_DISK[arg] ?? "missing",
    testFilesIn: (directory) => DIRECTORY_FILES[directory] ?? [],
  });

const plan = (argv: readonly string[], packageRoot?: string) =>
  planWithMissing(argv, packageRoot).runs;

describe("planTestRuns", () => {
  test("without paths, runs every kind and passes flags to each", () => {
    const runs = plan(["--", "--bail", "-t", "renders"]);

    expect(runs.map((run) => run.label)).toEqual(["unit", "dom", "e2e-unit"]);
    for (const run of runs) {
      expect(run.args.slice(-3)).toEqual(["--bail", "-t", "renders"]);
    }
  });

  test("with a file, runs only that file", () => {
    expect(plan(["src/features/avt/verdict.test.ts"])).toEqual([
      {
        label: "unit",
        args: ["./src/features/avt/verdict.test.ts"],
        scope: { kind: "files", files: ["src/features/avt/verdict.test.ts"] },
      },
    ]);
  });

  test("groups named files by kind with each kind's flags", () => {
    const runs = plan([
      "./src/lib/format.test.ts",
      "src/components/editor.dom.test.tsx",
      "e2e/unit/network-metrics.test.ts",
      "-t",
      "formats",
    ]);

    // `-t` leaves tests of each file out, so no run vouches for a file.
    expect(runs).toEqual([
      {
        label: "unit",
        args: ["./src/lib/format.test.ts", "-t", "formats"],
        scope: { kind: "filtered" },
      },
      {
        label: "dom",
        args: [
          "--isolate",
          "./src/components/editor.dom.test.tsx",
          "-t",
          "formats",
        ],
        scope: { kind: "filtered" },
      },
      {
        label: "e2e-unit",
        args: [
          "--parallel=2",
          "./e2e/unit/network-metrics.test.ts",
          "-t",
          "formats",
        ],
        scope: { kind: "filtered" },
      },
    ]);
    expect(
      plan([
        "./src/lib/format.test.ts",
        "src/components/editor.dom.test.tsx",
        "e2e/unit/network-metrics.test.ts",
      ]).map((run) => run.scope),
    ).toEqual([
      { kind: "files", files: ["src/lib/format.test.ts"] },
      { kind: "files", files: ["src/components/editor.dom.test.tsx"] },
      { kind: "files", files: ["e2e/unit/network-metrics.test.ts"] },
    ]);
  });

  test("expands a directory to the test files under it", () => {
    expect(plan(["src/features/avt"])).toEqual([
      {
        label: "unit",
        args: [
          "./src/features/avt/verdict.test.ts",
          "./src/features/avt/claim-review.logic.test.ts",
        ],
        scope: {
          kind: "files",
          files: [
            "src/features/avt/verdict.test.ts",
            "src/features/avt/claim-review.logic.test.ts",
          ],
        },
      },
    ]);
  });

  test("an option's value stays with the option even when it names a directory", () => {
    const runs = plan(["-t", "scripts"]);

    expect(runs.map((run) => run.label)).toEqual(["unit", "dom", "e2e-unit"]);
    for (const run of runs) {
      expect(run.args.slice(-2)).toEqual(["-t", "scripts"]);
    }
  });

  // The scope holds paths as the matrix names them, relative to apps/web.
  test("keeps absolute paths as given, and scopes them to the package", () => {
    const runs = plan(["/repo/apps/web/e2e/unit/deferred-cleanup.test.ts"]);
    expect(runs).toEqual([
      {
        label: "e2e-unit",
        args: [
          "--parallel=2",
          "/repo/apps/web/e2e/unit/deferred-cleanup.test.ts",
        ],
        scope: {
          kind: "files",
          files: ["e2e/unit/deferred-cleanup.test.ts"],
        },
      },
    ]);
    expect(
      runCoversFile(
        runs[0]?.scope ?? { kind: "filtered" },
        "e2e/unit/deferred-cleanup.test.ts",
      ),
    ).toBe(true);
  });

  test("keeps drive-rooted absolute paths as given, and scopes them to the package", () => {
    expect(
      plan(
        ["C:\\repo\\apps\\web\\src\\lib\\format.test.ts"],
        "C:\\repo\\apps\\web",
      ),
    ).toEqual([
      {
        label: "unit",
        args: ["C:/repo/apps/web/src/lib/format.test.ts"],
        scope: { kind: "files", files: ["src/lib/format.test.ts"] },
      },
    ]);
  });

  test("a relative path with `..` or `./` segments scopes to the file it names", () => {
    const scopeOf = (arg: string, packageRoot: string) =>
      planTestRuns({
        argv: [arg],
        packageRoot,
        pathKind: () => "file",
        testFilesIn: () => [],
      }).runs.map((run) => run.scope);

    for (const arg of [
      "../web/src/components/chat/x.dom.test.tsx",
      "src/components/../components/chat/x.dom.test.tsx",
      "././src/components/chat/x.dom.test.tsx",
    ]) {
      const scopes = scopeOf(arg, "/repo/apps/web");
      expect(scopes, arg).toEqual([
        { kind: "files", files: ["src/components/chat/x.dom.test.tsx"] },
      ]);
      expect(
        runCoversFile(
          scopes[0] ?? { kind: "filtered" },
          "src/components/chat/x.dom.test.tsx",
        ),
        arg,
      ).toBe(true);
    }
    expect(
      scopeOf("..\\web\\.\\src\\lib\\format.test.ts", "C:\\repo\\apps\\web"),
    ).toEqual([{ kind: "files", files: ["src/lib/format.test.ts"] }]);
  });

  test("an absolute directory scopes its files to the package", () => {
    expect(
      planTestRuns({
        argv: ["/repo/apps/web/src/features/avt"],
        packageRoot: "/repo/apps/web",
        pathKind: () => "directory",
        testFilesIn: (directory) => [`${directory}/verdict.test.ts`],
      }).runs.map((run) => run.scope),
    ).toEqual([{ kind: "files", files: ["src/features/avt/verdict.test.ts"] }]);
  });

  test("a caller flag that leaves files or tests out narrows every run, unlike the unit run's own ignore patterns", () => {
    for (const flags of [
      ["--changed"],
      ["--changed=origin/main"],
      ["--path-ignore-patterns=src/lib/**"],
      ["--path-ignore-patterns", "src/lib/**"],
      ["--only"],
      ["--shard=1/2"],
      ["--test-name-pattern=formats"],
    ]) {
      for (const runs of [
        plan(flags),
        plan(["src/features/avt/verdict.test.ts", ...flags]),
      ]) {
        expect(runs.length).toBeGreaterThan(0);
        for (const run of runs) {
          expect(run.scope).toEqual({ kind: "filtered" });
        }
      }
    }
    const unit = plan([]).find((run) => run.label === "unit");
    expect(
      unit?.args.some((arg) => arg.startsWith("--path-ignore-patterns=")),
    ).toBe(true);
    expect(unit?.scope).toEqual({ kind: "suite", suite: "unit" });
  });

  test("a directory without test files plans nothing to run", () => {
    expect(
      planTestRuns({
        argv: ["src/features/avt"],
        pathKind: () => "directory",
        testFilesIn: () => [],
      }).runs,
    ).toEqual([]);
  });

  test("reports a mistyped path instead of running it as a filter", () => {
    expect(planWithMissing(["src/features/avt/verdcit.test.ts"])).toEqual({
      runs: [],
      missingPaths: ["src/features/avt/verdcit.test.ts"],
    });
    const { missingPaths } = planWithMissing(["format.test.ts", "-t", "x"]);
    expect(missingPaths).toEqual(["format.test.ts"]);
  });

  test("gives each run its own reporter outfile", () => {
    const runs = plan([
      "--reporter=junit",
      "--reporter-outfile",
      "out/results.xml",
    ]);

    expect(runs.map((run) => run.args.at(-1))).toEqual([
      "out/results.unit.xml",
      "out/results.dom.xml",
      "out/results.e2e-unit.xml",
    ]);
    const inline = plan(["--reporter-outfile=results.xml"]);
    expect(inline.map((run) => run.args.at(-1))).toEqual([
      "--reporter-outfile=results.unit.xml",
      "--reporter-outfile=results.dom.xml",
      "--reporter-outfile=results.e2e-unit.xml",
    ]);
  });

  test("a single run keeps the reporter outfile as given", () => {
    const runs = plan([
      "src/features/avt/verdict.test.ts",
      "--reporter-outfile=results.xml",
    ]);

    expect(runs).toEqual([
      {
        label: "unit",
        args: [
          "./src/features/avt/verdict.test.ts",
          "--reporter-outfile=results.xml",
        ],
        scope: { kind: "files", files: ["src/features/avt/verdict.test.ts"] },
      },
    ]);
  });

  test("a bare name that is not a path stays a filter, and the suite runs it narrows vouch for no file", () => {
    const { runs, missingPaths } = planWithMissing(["verdict"]);

    expect(missingPaths).toEqual([]);
    expect(runs.map((run) => run.label)).toEqual(["unit", "dom", "e2e-unit"]);
    for (const run of runs) {
      expect(run.scope).toEqual({ kind: "filtered" });
      expect(runCoversFile(run.scope, "src/features/avt/verdict.test.ts")).toBe(
        false,
      );
    }
    expect(plan([]).map((run) => run.scope)).toEqual([
      { kind: "suite", suite: "unit" },
      { kind: "suite", suite: "dom" },
      { kind: "suite", suite: "e2e-unit" },
    ]);
  });

  test("a JUnit report reuses the outfile the caller gave, or adds one", () => {
    expect(withJunitReport(["./a.test.ts"], "/tmp/r.xml")).toEqual({
      args: [
        "./a.test.ts",
        "--reporter=junit",
        "--reporter-outfile=/tmp/r.xml",
      ],
      junitPath: "/tmp/r.xml",
    });
    for (const args of [
      ["--reporter=junit", "--reporter-outfile=out/web.dom-1.xml"],
      ["--reporter", "junit", "--reporter-outfile", "out/web.dom-1.xml"],
    ]) {
      expect(withJunitReport(args, "/tmp/r.xml")).toEqual({
        args,
        junitPath: "out/web.dom-1.xml",
      });
    }
    expect(
      withJunitReport(["--reporter-outfile=out/web.xml"], "/tmp/r.xml"),
    ).toEqual({
      args: ["--reporter-outfile=out/web.xml", "--reporter=junit"],
      junitPath: "out/web.xml",
    });
    expect(withJunitReport(["--reporter=dots"], "/tmp/r.xml")).toBeUndefined();
  });

  // Bun applies the last `--reporter` and `--reporter-outfile` it is given.
  test("a JUnit report follows the last reporter and outfile the caller gave", () => {
    expect(
      withJunitReport(["--reporter=junit", "--reporter=dots"], "/tmp/r.xml"),
    ).toBeUndefined();
    expect(
      withJunitReport(
        ["--reporter", "dots", "--reporter=junit", "--reporter-outfile=a.xml"],
        "/tmp/r.xml",
      ),
    ).toEqual({
      args: [
        "--reporter",
        "dots",
        "--reporter=junit",
        "--reporter-outfile=a.xml",
      ],
      junitPath: "a.xml",
    });
    expect(
      withJunitReport(
        [
          "--reporter=junit",
          "--reporter-outfile=a.xml",
          "--reporter-outfile",
          "b.xml",
        ],
        "/tmp/r.xml",
      )?.junitPath,
    ).toBe("b.xml");
  });

  const FULL_SUITE = [
    "e2e/unit/f.test.ts",
    ...["a", "b", "c", "d", "e", "f"].flatMap((name) => [
      `src/${name}.dom.test.tsx`,
      `src/${name}.test.ts`,
    ]),
  ];
  const splitPlan = (files: readonly string[], argv: readonly string[] = []) =>
    planTestRuns({
      argv,
      pathKind: () => "missing",
      testFilesIn: (directory) => (directory === "." ? files : []),
      parts: 2,
    }).runs;

  test("splits the DOM files and the unit files of the full suite, the DOM parts first", () => {
    const runs = splitPlan(FULL_SUITE, [
      "--reporter=junit",
      "--reporter-outfile=reports/web.xml",
    ]);
    expect(runs.map(({ label }) => label)).toEqual([
      "dom-1",
      "dom-2",
      "unit-1",
      "unit-2",
      "e2e-unit",
    ]);
    for (const { label, args, scope } of runs) {
      expect(args.slice(-2)).toEqual([
        "--reporter=junit",
        `--reporter-outfile=reports/web.${label}.xml`,
      ]);
      expect(args.includes("--isolate")).toBe(label.startsWith("dom-"));
      // A part vouches for exactly the files it names.
      expect(scope).toEqual(
        label === "e2e-unit"
          ? { kind: "suite", suite: "e2e-unit" }
          : {
              kind: "files",
              files: args
                .filter((arg) => arg.startsWith("./"))
                .map((arg) => arg.slice(2)),
            },
      );
    }
    expect(
      runs
        .flatMap(({ scope }) => (scope.kind === "files" ? scope.files : []))
        .toSorted(),
    ).toEqual(FULL_SUITE.filter((file) => file.startsWith("src/")).toSorted());
  });

  test("adding a file moves no other file to another part", () => {
    const partOf = (files: readonly string[], file: string) =>
      splitPlan(files).find(({ scope }) => runCoversFile(scope, file))?.label;
    const added = ["src/0.dom.test.tsx", "src/0.test.ts", ...FULL_SUITE];
    for (const file of FULL_SUITE) {
      expect(partOf(added, file), file).toBe(partOf(FULL_SUITE, file));
    }
  });

  // `bun test` without a file runs the whole package.
  test("a part without files does not run", () => {
    expect(
      splitPlan(["src/a.test.ts"]).filter(({ label }) =>
        label.startsWith("unit"),
      ),
    ).toEqual([
      {
        label: expect.stringMatching(/^unit-[12]$/u),
        args: ["./src/a.test.ts"],
        scope: { kind: "files", files: ["src/a.test.ts"] },
      },
    ]);
  });

  // The parts name their files, so a file whose name only Bun's own discovery
  // knows (`x.spec.ts`) would run nowhere.
  test("a full run executes every test file of the package in exactly one process", () => {
    const { runs } = planTestRuns({
      argv: [],
      pathKind: () => "missing",
      testFilesIn: webTestFilesIn(PACKAGE_ROOT),
      parts: SUITE_PARTS,
    });
    // Playwright runs the rest of e2e/.
    const discovered = [
      ...new Bun.Glob("**/*{.,_}{test,spec}.{ts,tsx,js,jsx}").scanSync({
        cwd: PACKAGE_ROOT,
      }),
    ]
      .map((file) => file.replaceAll("\\", "/"))
      .filter(
        (file) =>
          !file.split("/").includes("node_modules") &&
          (!file.startsWith("e2e/") || file.startsWith("e2e/unit/")),
      );
    expect(discovered.length).toBeGreaterThan(0);
    expect(
      discovered.filter(
        (file) =>
          runs.filter(({ scope }) => runCoversFile(scope, file)).length !== 1,
      ),
    ).toEqual([]);
  });

  // React keeps the timers of the window it is first loaded under, and closing
  // that window stops them for every later file of the same process.
  test("a unit file never registers a global document", () => {
    const unitFiles = webTestFilesIn(PACKAGE_ROOT)(".").filter((file) =>
      runCoversFile({ kind: "suite", suite: "unit" }, file),
    );
    expect(unitFiles.length).toBeGreaterThan(0);
    expect(
      unitFiles.filter((file) =>
        /\bGlobalRegistrator\s*\.\s*register\b/u.test(
          readFileSync(path.join(PACKAGE_ROOT, file), "utf-8"),
        ),
      ),
      "Name these files *.dom.test.ts or *.dom.test.tsx, which run in a process of their own",
    ).toEqual([]);
  });

  // Bun runs every file any of its filters matches, so a part that names its
  // files would run them all whatever name the caller gave.
  test("a bare name narrows the unsplit runs", () => {
    const { runs } = planTestRuns({
      argv: ["verdict"],
      pathKind: () => "missing",
      testFilesIn: () => ["src/a.test.ts", "src/b.test.ts"],
      parts: 2,
    });
    expect(runs.map(({ label }) => label)).toEqual(["unit", "dom", "e2e-unit"]);
    expect(runs[0]?.args).not.toContain("./src/a.test.ts");
  });

  test("isolates DOM tests and Start server mocks exactly once in every plan", () => {
    const isolatedFiles = [
      "src/a.dom.test.ts",
      "src/b.dom.test.tsx",
      "src/server-render-admission.test.ts",
      "src/server.test.ts",
    ];
    const files = [...isolatedFiles, "src/c.test.ts", "src/d.test.tsx"];
    const planned = (argv: readonly string[], parts: number) =>
      planTestRuns({
        argv,
        pathKind: (arg) => (files.includes(arg) ? "file" : "missing"),
        testFilesIn: (directory) => (directory === "." ? files : []),
        parts,
      }).runs;
    const runsOf = (runs: ReturnType<typeof planned>, file: string) =>
      runs.filter(({ args }) => {
        if (args.includes(`./${file}`)) {
          return true;
        }
        // A full-suite run names no files: the unit run takes every test
        // file its ignore patterns leave, the DOM run filters by name.
        const ignores = args
          .filter((arg) => arg.startsWith("--path-ignore-patterns="))
          .map((arg) => arg.slice("--path-ignore-patterns=".length));
        return (
          !args.some((arg) => arg.startsWith("./")) &&
          (ignores.length > 0
            ? !ignores.some((pattern) => new Bun.Glob(pattern).match(file))
            : args.some((arg) => !arg.startsWith("-") && file.includes(arg)))
        );
      });

    for (const runs of [planned(files, 1), planned([], 1), planned([], 2)]) {
      for (const file of isolatedFiles) {
        const fileRuns = runsOf(runs, file);
        expect(fileRuns).toHaveLength(1);
        expect(fileRuns[0]?.args).toContain("--isolate");
      }
      // A run's scope names exactly the files its arguments run.
      for (const file of files) {
        expect(
          runs
            .filter((run) => runCoversFile(run.scope, file))
            .map((run) => run.label),
        ).toEqual(runsOf(runs, file).map((run) => run.label));
      }
    }
  });

  test("named files are never split into parts", () => {
    const result = planTestRuns({
      argv: ["src/a.dom.test.tsx"],
      pathKind: (arg) => (arg === "src/a.dom.test.tsx" ? "file" : "missing"),
      testFilesIn: () => [],
      parts: 2,
    });
    expect(result.runs.map((run) => run.label)).toEqual(["dom"]);
  });
});
