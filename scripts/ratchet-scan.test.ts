import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { suppressionTrends } from "./lint-suppressions";
import {
  assessMeasurements,
  openSourceTree,
  RATCHET_METRICS,
  type RatchetMetric,
  scanTree,
  selectMetricFiles,
} from "./ratchet";

const ROOT = path.resolve(import.meta.dir, "..");

// What a metric scanned before the walk was shared: its own globs, walked
// fresh, each match once, minus its excludes.
const ownSelection = (
  metric: Extract<RatchetMetric, { scope: "file" }>,
): string[] => {
  const seen = new Set<string>();
  for (const glob of metric.include) {
    for (const rel of new Bun.Glob(glob).scanSync(ROOT)) {
      seen.add(rel);
    }
  }
  return [...seen].filter((rel) => !metric.exclude(rel)).toSorted();
};

describe("shared ratchet scan", () => {
  test("a constructor-named metric cannot inherit a missing snapshot", () => {
    const metric = {
      id: "constructor",
      scope: "repo",
      perFile: true,
      description: "fixture",
      count: () => ({ count: 1, files: { "a.ts": 1 } }),
    } satisfies RatchetMetric;
    expect(
      assessMeasurements({
        current: { [metric.id]: metric.count() },
        baseline: {},
        metrics: [metric],
      }).allowed,
    ).toBe(false);
    expect(() =>
      assessMeasurements({ current: {}, baseline: {}, metrics: [metric] }),
    ).toThrow("ratchet metric constructor is missing from the snapshot");
  });

  for (const file of [
    "__proto__",
    "constructor",
    "toString",
    "hasOwnProperty",
    "1",
    "žluťoučký.ts",
  ]) {
    test(`a repository measurement retains the own file ${file}`, () => {
      const measurement = { count: 2, files: { [file]: 2 } };
      const metric = {
        id: "own-files",
        scope: "repo",
        perFile: true,
        description: "fixture",
        count: () => measurement,
      } satisfies RatchetMetric;
      const result = scanTree({
        tree: openSourceTree(ROOT),
        metrics: [metric],
      });
      expect(result.snapshot[metric.id]).toEqual(measurement);
      const assessment = assessMeasurements({
        current: result.snapshot,
        baseline: { [metric.id]: { count: 2, files: { "previous.ts": 2 } } },
        metrics: [metric],
      });
      expect(assessment.allowed).toBe(false);
      expect(assessment.diffs[0]?.regressedFiles).toEqual([
        { file, from: 0, to: 2 },
      ]);
      expect(Object.hasOwn(result.snapshot[metric.id]?.files ?? {}, file)).toBe(
        true,
      );
    });
  }

  test("every file metric scans exactly the files its own globs select", () => {
    const tree = openSourceTree(ROOT);
    for (const metric of RATCHET_METRICS) {
      if (metric.scope !== "file") {
        continue;
      }
      expect({
        id: metric.id,
        files: selectMetricFiles(tree, metric).toSorted(),
      }).toEqual({ id: metric.id, files: ownSelection(metric) });
    }
  }, 35_000);

  test("indirect exception budgets reject new and relocated owners", () => {
    const root = mkdtempSync(path.join(tmpdir(), "ratchet-indirect-"));
    const metric =
      RATCHET_METRICS.find(
        ({ id }) => id === "outbound-indirect-access-exceptions",
      ) ?? panic("Indirect exception metric is missing");
    const owner = "apps/web/src/runtime.ts";
    const written = new Set<string>();
    const measure = (owners: readonly string[]) => {
      for (const file of written) {
        rmSync(path.join(root, file));
      }
      written.clear();
      for (const file of owners) {
        mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        writeFileSync(path.join(root, file), "void import(mod);");
        written.add(file);
      }
      return scanTree({ tree: openSourceTree(root), metrics: [metric] })
        .snapshot;
    };
    try {
      expect(metric.growth).toBe("shrink-only");
      expect(metric.perFile).toBe(true);
      const baseline = measure([owner]);
      expect(baseline[metric.id]).toEqual({ count: 1, files: { [owner]: 1 } });
      const assess = (owners: readonly string[]) =>
        assessMeasurements({
          current: measure(owners),
          baseline,
          metrics: [metric],
        });
      expect(assess([owner]).allowed).toBe(true);
      expect(assess([]).allowed).toBe(true);
      expect(assess(["apps/web/src/other.ts"]).allowed).toBe(false);
      expect(assess([owner, "apps/web/src/other.ts"]).allowed).toBe(false);
      expect(measure(["apps/web/src/fixture.test.ts"])[metric.id]).toEqual({
        count: 0,
        files: {},
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("the unclassified handler failure census counts only ungraded 5xx constructions", () => {
    const root = mkdtempSync(path.join(tmpdir(), "ratchet-unclassified-"));
    const file = "apps/api/src/handlers/fixture.ts";
    const metric =
      RATCHET_METRICS.find(
        ({ id }) => id === "unclassified-handler-failures",
      ) ?? panic("Unclassified handler failure metric is missing");
    try {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      writeFileSync(
        path.join(root, file),
        [
          'new HandlerError({ status: 500, message: "a" });',
          'new HandlerError({ status: ok ? 404 : 503, message: "b" });',
          'new HandlerError({ status: 502, code: "unknown", message: "c" });',
          'new HandlerError({ status: 503, code: "upstream_unavailable", message: "d" });',
          'classifyFailure(new HandlerError({ status: 500, message: "e" }), "rls_denied");',
          'new HandlerError({ status: 404, message: "f" });',
          'new HandlerError({ status, message: "g" });',
          // A string literal names no status.
          'new HandlerError({ status: raw === "500" ? 404 : 409, message: "h" });',
        ].join("\n"),
      );
      expect(
        scanTree({ tree: openSourceTree(root), metrics: [metric] }).snapshot[
          metric.id
        ],
      ).toEqual({ count: 3, files: { [file]: 3 } });
      expect(metric.perFile).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("the issueless validation refusal census counts validation refusals that name no field", () => {
    const root = mkdtempSync(path.join(tmpdir(), "ratchet-issueless-"));
    const file = "apps/api/src/handlers/fixture.ts";
    const metric =
      RATCHET_METRICS.find(
        ({ id }) => id === "issueless-validation-refusals",
      ) ?? panic("Issueless validation refusal metric is missing");
    try {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      writeFileSync(
        path.join(root, file),
        [
          // Counted: a validation code, or no code and a validation status.
          'new HandlerError({ status: 400, code: "validation_error", message: "a" });',
          'new HandlerError({ status: 400, message: "b" });',
          'new HandlerError({ status: ok ? 422 : 404, message: "c" });',
          'new HandlerError({ status: 409, code: ok ? "validation_error" : "conflict", message: "d" });',
          'new HandlerError({ status: 400, message: "k", issues: [] });',
          // Not counted: issues named, a domain code (a stated census limit:
          // it falls back to its status), another status, opaque, a string.
          'new HandlerError({ status: 400, code: "validation_error", message: "e", issues });',
          'new HandlerError({ status: 400, code: "name_search_unsupported", message: "f" });',
          'new HandlerError({ status: 404, message: "g" });',
          'new HandlerError({ status, message: "h" });',
          'new HandlerError({ ...props, status: 400, message: "i" });',
          'new HandlerError({ status: 400, code, message: "j" });',
          'new HandlerError({ status: raw === "400" ? 404 : 409, message: "l" });',
        ].join("\n"),
      );
      expect(
        scanTree({ tree: openSourceTree(root), metrics: [metric] }).snapshot[
          metric.id
        ],
      ).toEqual({ count: 5, files: { [file]: 5 } });
      expect(metric.perFile).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  describe("model dispatch census", () => {
    const metricById = (id: string) =>
      RATCHET_METRICS.find((metric) => metric.id === id) ??
      panic(`${id} is missing`);
    const callers = metricById("model-dispatch-callers");
    const references = metricById("model-dispatch-references");
    const metrics = [callers, references];
    const module = '"@/api/lib/tanstack-ai-generate"';
    const dispatch = `import { generateTanStackTextForTask } from ${module};`;
    const existing = "apps/api/src/handlers/existing.ts";
    const measure = (files: Readonly<Record<string, string>>) => {
      const root = mkdtempSync(path.join(tmpdir(), "ratchet-dispatch-"));
      try {
        for (const [file, source] of Object.entries(files)) {
          mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
          writeFileSync(path.join(root, file), source);
        }
        return scanTree({ tree: openSourceTree(root), metrics }).snapshot;
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    };
    const refusedBy = (files: Readonly<Record<string, string>>) =>
      assessMeasurements({
        current: measure(files),
        baseline: measure({ [existing]: dispatch }),
        metrics,
      })
        .diffs.filter(({ status }) => status === "regressed")
        .map(({ id }) => id);

    test("refuses a new caller, also next to the owner or in a freed place", () => {
      const reached = `const { streamTanStackChatRun: run } = await import(${module});`;
      for (const file of [
        "apps/api/src/handlers/new.ts",
        "apps/api/src/lib/ai-execution/wrapper.ts",
      ]) {
        expect(refusedBy({ [existing]: dispatch, [file]: reached })).toContain(
          callers.id,
        );
        expect(measure({ [file]: reached })[callers.id]?.files).toEqual({
          [file]: 1,
        });
      }
      expect(
        refusedBy({
          [existing]: dispatch,
          "apps/api/src/lib/ai-execution/customer-completion.ts": dispatch,
          "apps/api/src/handlers/fixture.test.ts": dispatch,
        }),
      ).toEqual([]);
      expect(callers.growth).toBe("shrink-only");
    });

    test("holds a listed file to its references, which an allowance can fund", () => {
      for (const added of [
        "generateTanStackTextForTask({});",
        "const run = generateTanStackTextForTask;",
        "hand({ generateTanStackTextForTask });",
        "deps.generateTanStackTextForTask({});",
        'deps["generateTanStackTextForTask"]({});',
      ]) {
        expect(refusedBy({ [existing]: `${dispatch}\n${added}` })).toEqual([
          references.id,
        ]);
      }
      expect(references).toMatchObject({ perFile: true });
      expect(references.growth).toBeUndefined();
    });

    test("follows a renamed import or copy to its calls", () => {
      const count = (source: string) =>
        measure({ [existing]: source })[references.id]?.count;
      expect(
        count(
          `import { generateTanStackTextForTask as ask } from ${module}; ask(1); ask(2); other.ask(3);`,
        ),
      ).toBe(3);
      expect(
        count(`${dispatch} const ask = generateTanStackTextForTask; ask(1);`),
      ).toBe(3);
    });

    test("follows a copy of an alias, chained and in any order", () => {
      const imported = `import { generateTanStackTextForTask as raw } from ${module};`;
      // The import, each hand-on and each call count; a binding does not.
      expect(
        measure({ [existing]: `${imported} const invoke = raw; invoke(1);` })[
          references.id
        ]?.count,
      ).toBe(3);
      expect(
        measure({
          [existing]: `const call = () => last(1); ${imported} const last = invoke; const invoke = raw;`,
        })[references.id]?.count,
      ).toBe(4);
    });

    test("takes no alias from a parameter name in a type", () => {
      const named = "{ generateTanStackTextForTask: run }: Deps";
      for (const declaration of [
        `type Call = (${named}) => void;`,
        `interface Seam { call(${named}): void }`,
        `declare function call(${named}): void;`,
      ]) {
        expect(
          measure({ [existing]: `${declaration} run(1);` })[references.id]
            ?.count ?? 0,
        ).toBe(0);
      }
    });

    test("ignores strings, templates, comments, types and literal keys", () => {
      expect(
        refusedBy({
          [existing]: dispatch,
          "apps/api/src/handlers/unrelated.ts": [
            `import type { generateTanStackTextForTask } from ${module};`,
            `import { type streamTanStackChatRun } from ${module};`,
            `import type { generateTanStackObjectForTask as run } from ${module};`,
            "run();",
            "type Ask = typeof generateTanStackTextForTask;",
            "type Deps = { generateTanStackTextForTask: Ask };",
            "interface Seam { generateTanStackTextForTask: Ask }",
            "// generateTanStackTextForTask",
            'log("generateTanStackTextForTask");',
            "log(`generateTanStackTextForTask`);",
            "const seam = { generateTanStackTextForTask: null };",
          ].join("\n"),
        }),
      ).toEqual([]);
    });
  });

  test("the local run backlog only shrinks, name by name", () => {
    const metric =
      RATCHET_METRICS.find(({ id }) => id === "local-run-backlog") ??
      panic("Local run backlog metric is missing");
    const file = "apps/api/src/lib/ai-execution/local-run-backlog.ts";
    const scan = (source: string | null) => {
      const root = mkdtempSync(path.join(tmpdir(), "ratchet-local-run-"));
      try {
        if (source !== null) {
          mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
          writeFileSync(path.join(root, file), source);
        }
        return scanTree({ tree: openSourceTree(root), metrics: [metric] })
          .snapshot;
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    };
    const lists = (
      kinds: readonly string[],
      decisions: readonly string[],
      tools: Readonly<Record<string, string>>,
      ownPath: readonly string[] = [],
    ) =>
      [
        `export const NOT_YET_OWNED_KINDS = ${JSON.stringify(kinds)} as const;`,
        `export const OWN_PATH_KINDS = [${ownPath
          .map(
            (kind) => `{ kind: ${JSON.stringify(kind)}, file: "f", call: "c" }`,
          )
          .join(", ")}] as const;`,
        `const CLOUD_ONLY_DECISIONS = ${JSON.stringify(decisions)} as const;`,
        `export const HAND_WRITTEN_CHAT_TOOLS = { ${Object.entries(tools)
          .map(
            ([name, answer]) =>
              `${name}: ${answer === "cloud_only" ? "CLOUD_ONLY_CHAT_TOOL" : JSON.stringify(answer)}`,
          )
          .join(", ")} } as const;`,
      ].join("\n");
    const measure = (...entries: Parameters<typeof lists>) =>
      scan(lists(...entries));
    const base = { a: "cloud_only", b: "web_access" };
    const baseline = measure(["k"], ["d"], base);
    const allowed = (...entries: Parameters<typeof lists>) =>
      assessMeasurements({
        current: measure(...entries),
        baseline,
        metrics: [metric],
      }).allowed;
    expect(allowed(["k"], ["d"], base)).toBe(true);
    expect(allowed([], [], { b: "web_access" })).toBe(true);
    expect(allowed(["k"], ["d"], { ...base, a: "subagents" })).toBe(true);
    expect(allowed(["other"], ["d"], base)).toBe(false);
    expect(allowed(["k"], ["d", "e"], base)).toBe(false);
    expect(allowed(["k"], ["d"], { ...base, c: "cloud_only" })).toBe(false);
    expect(allowed(["k"], ["d"], { ...base, c: "web_access" })).toBe(false);
    expect(allowed(["k"], ["d"], { ...base, b: "cloud_only" })).toBe(false);

    // A move to the kinds with a path of their own lowers nothing, and that
    // list takes no kind the backlog did not hold.
    expect(measure([], ["d"], base, ["k"])).toEqual(baseline);
    expect(allowed(["k"], ["d"], base, ["other"])).toBe(false);

    // The answer spelled as its value is no harness feature.
    const spelled = scan(
      lists(["k"], ["d"], base).replace("CLOUD_ONLY_CHAT_TOOL", '"cloud_only"'),
    );
    expect(spelled).toEqual(baseline);

    // Read as data: code beside the lists never runs, and a list that is not
    // literal, or is gone, fails instead of counting as empty.
    const marker = "local-run-backlog-ran";
    scan(`${lists(["k"], ["d"], base)}\nglobalThis["${marker}"] = true;`);
    expect(marker in globalThis).toBe(false);
    const unreadable = [
      lists(["k"], ["d"], base).replace('["k"]', '[...["k"]]'),
      lists(["k"], ["d"], base).replace('["d"]', "readDecisions()"),
      lists(["k"], ["d"], base).replace("a: ", "...more, a: "),
      lists(["k"], ["d"], base).replace("CLOUD_ONLY_CHAT_TOOL", "other"),
      lists(["k"], ["d"], base).replace("NOT_YET_OWNED_KINDS", "RENAMED"),
      lists(["k"], ["d"], base).replace("OWN_PATH_KINDS", "RENAMED"),
      lists([], ["d"], base, ["k"]).replace('kind: "k"', "kind: k"),
      "",
    ];
    for (const source of unreadable) {
      expect(() => scan(source)).toThrow("is not a list of literal entries");
    }
    expect(() => scan(null)).toThrow("is missing");
  });

  test("the chat page's action gaps only shrink, name by name", () => {
    const metric =
      RATCHET_METRICS.find(({ id }) => id === "chat-page-action-gaps") ??
      panic("Chat page action gaps metric is missing");
    const file = "apps/api/src/tests/helpers/chat-page-action-gaps.ts";
    const scan = (source: string | null) => {
      const root = mkdtempSync(path.join(tmpdir(), "ratchet-action-gaps-"));
      try {
        if (source !== null) {
          mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
          writeFileSync(path.join(root, file), source);
        }
        return scanTree({ tree: openSourceTree(root), metrics: [metric] })
          .snapshot;
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    };
    const list = (names: readonly string[]) =>
      `const CHAT_PAGE_ACTION_GAPS = ${JSON.stringify(names)} as const satisfies readonly ChatUserAction[];`;
    const baseline = scan(list(["copy", "export"]));
    const allowed = (names: readonly string[]) =>
      assessMeasurements({
        current: scan(list(names)),
        baseline,
        metrics: [metric],
      }).allowed;
    expect(allowed(["copy", "export"])).toBe(true);
    expect(allowed(["copy"])).toBe(true);
    expect(allowed([])).toBe(true);
    expect(allowed(["copy", "fork"])).toBe(false);
    expect(allowed(["copy", "export", "fork"])).toBe(false);

    // Exporting the list changes no count, and another list is not it.
    expect(scan(`export ${list(["copy", "export"])}`)).toEqual(baseline);
    expect(
      scan(`const OTHER = ["x"] as const;\n${list(["copy", "export"])}`),
    ).toEqual(baseline);

    // A list that is not literal, or is gone, never counts as empty.
    expect(() => scan(list(["copy"]).replace("[", '[...["fork"], '))).toThrow(
      "is not a list of literal entries",
    );
    expect(() =>
      scan(list(["copy"]).replace("CHAT_PAGE_ACTION_GAPS", "RENAMED")),
    ).toThrow("holds no list");
    expect(() => scan("")).toThrow("holds no list");
    expect(() => scan(null)).toThrow("is missing");
  });

  test("counters parse through the shared per-file memo", async () => {
    // oxlint-disable-next-line no-source-text-assertion/no-source-text-assertion -- a second parse gives the same counts and only costs time
    const counters = await Bun.file(
      path.join(ROOT, "scripts/ratchet.ts"),
    ).text();
    expect(counters).not.toContain("ts.createSourceFile(");
  });

  test("a .ts generic arrow cannot hide subsequent audit directives", () => {
    const root = mkdtempSync(path.join(tmpdir(), "ratchet-dialect-"));
    const file = "apps/api/src/handlers/generic.ts";
    try {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      writeFileSync(
        path.join(root, file),
        [
          "const identity = <T>(value: T) => value;",
          "// audit: skip - after a generic arrow",
        ].join("\n"),
      );
      const metrics = RATCHET_METRICS.filter(
        ({ id }) => id === "audit-skip-directives",
      );
      expect(
        scanTree({ tree: openSourceTree(root), metrics }).snapshot[
          "audit-skip-directives"
        ]?.files,
      ).toEqual({ [file]: 1 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a quote inside a comment cannot hide the code after it", () => {
    const root = mkdtempSync(path.join(tmpdir(), "ratchet-comment-quote-"));
    const file = "apps/api/src/handlers/comment-quote.ts";
    try {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      writeFileSync(
        path.join(root, file),
        [
          "// the model's reply",
          "const a = input ?? [];",
          "/** Pass `items once. */",
          "const b = items ?? [];",
          "const url = 'http://x/?? []'; const c = more ?? []; // it's done",
          "/* a ` b */ const d = rest ?? [];",
        ].join("\n"),
      );
      const metrics = RATCHET_METRICS.filter(
        ({ id }) => id === "nullish-array-fallback",
      );
      expect(
        scanTree({ tree: openSourceTree(root), metrics }).snapshot[
          "nullish-array-fallback"
        ]?.files,
      ).toEqual({ [file]: 4 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("an earlier scan's counts carry over only for identical text", () => {
    const metrics = RATCHET_METRICS.filter(({ id }) => id === "as-casts");
    const root = mkdtempSync(path.join(tmpdir(), "ratchet-scan-"));
    const source = (relative: string, contents: string) => {
      mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
      writeFileSync(path.join(root, relative), contents);
    };
    const kept = "apps/api/src/kept.ts";
    const edited = "apps/api/src/edited.ts";
    try {
      source(kept, "export const a = b as A;\n");
      source(edited, "export const c = d as C;\n");
      const first = scanTree({ tree: openSourceTree(root), metrics });

      source(edited, "export const c = d as C;\nexport const e = f as E;\n");
      const fresh = scanTree({ tree: openSourceTree(root), metrics });
      const reused = scanTree({
        tree: openSourceTree(root),
        metrics,
        previous: first,
      });
      expect(reused.snapshot).toEqual(fresh.snapshot);
      expect(fresh.snapshot["as-casts"]?.files).toEqual({
        [edited]: 2,
        [kept]: 1,
      });

      // Counts recorded for the same text are trusted as they stand, which is
      // what makes them reusable; counts for other text never are.
      const keptContent =
        first.files.get(kept)?.content ?? panic("kept file was not scanned");
      const poisoned = scanTree({
        tree: openSourceTree(root),
        metrics,
        previous: {
          snapshot: {},
          role: "head",
          files: new Map([
            [
              kept,
              { content: keptContent, counts: new Map([["as-casts", 5]]) },
            ],
            [edited, { content: "", counts: new Map([["as-casts", 9]]) }],
          ]),
        },
      });
      expect(poisoned.snapshot["as-casts"]?.files).toEqual({
        [edited]: 2,
        [kept]: 5,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("reuse preserves measurement roles and recomputes repository interactions", () => {
    const root = mkdtempSync(path.join(tmpdir(), "ratchet-role-reuse-"));
    const kept = "kept.ts";
    const added = "added.ts";
    let fileCalls = 0;
    let roleCalls = 0;
    let repoCalls = 0;
    const metrics = [
      {
        scope: "file",
        id: "independent",
        description: "Fixture occurrence count",
        include: ["*.ts"],
        exclude: () => false,
        count: (content: string) => {
          fileCalls += 1;
          return content.length;
        },
      },
      {
        scope: "file",
        id: "nonpositive",
        description: "Fixture excluded occurrence count",
        include: ["*.ts"],
        exclude: () => false,
        count: () => -1,
      },
      {
        scope: "file",
        id: "sensitive",
        description: "Fixture role count",
        measurement: "role-sensitive",
        include: ["*.ts"],
        exclude: () => false,
        count: (_content, { role }) => {
          roleCalls += 1;
          return role === "head" ? 1 : 2;
        },
      },
      {
        scope: "repo",
        id: "interactions",
        description: "Fixture file pair count",
        count: ({ root: directory }) => {
          repoCalls += 1;
          const size = [...new Bun.Glob("*.ts").scanSync(directory)].length;
          const count = size > 1 ? size : 0;
          return { count, files: count === 0 ? {} : { [kept]: count } };
        },
      },
    ] as const satisfies readonly RatchetMetric[];
    try {
      writeFileSync(path.join(root, kept), "x");
      const head = scanTree({ tree: openSourceTree(root), metrics });
      writeFileSync(path.join(root, added), "xx");
      const base = scanTree({
        tree: openSourceTree(root, { role: "base" }),
        metrics,
        previous: head,
      });
      expect(base.snapshot["nonpositive"]).toEqual({ count: 0, files: {} });
      expect(fileCalls).toBe(2);
      expect(roleCalls).toBe(3);
      expect(repoCalls).toBe(2);
      expect(base.snapshot["sensitive"]?.files).toEqual({
        [added]: 2,
        [kept]: 2,
      });
      expect(base.snapshot["interactions"]?.count).toBe(2);
      expect(base.snapshot).toEqual(
        scanTree({ tree: openSourceTree(root, { role: "base" }), metrics })
          .snapshot,
      );
      const tracked = scanTree({
        tree: openSourceTree(root, { trackedFiles: new Set([kept]) }),
        metrics: metrics.filter(({ scope }) => scope === "file"),
        previous: base,
      });
      expect(tracked.snapshot["independent"]?.files).toEqual({ [kept]: 1 });
      expect(tracked.snapshot["sensitive"]?.files).toEqual({ [kept]: 1 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

test("outbound transport identities only shrink within each owner", () => {
  const root = mkdtempSync(path.join(tmpdir(), "ratchet-outbound-owner-"));
  const file = "apps/api/src/handlers/transport-owner.ts";
  const metrics = RATCHET_METRICS.filter(
    ({ id }) => id === "api-legacy-outbound-transports",
  );
  try {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    const measure = (source: string) => {
      writeFileSync(path.join(root, file), source);
      return scanTree({ tree: openSourceTree(root), metrics }).snapshot;
    };
    const baseline = measure("void fetch(url);");
    expect(
      assessMeasurements({
        current: measure("void fetch(url);"),
        baseline,
        metrics,
      }).allowed,
    ).toBe(true);
    expect(
      assessMeasurements({
        current: measure("export const ready = true;"),
        baseline,
        metrics,
      }).allowed,
    ).toBe(true);
    for (const module of ["undici", "node:http", "node:https"]) {
      const current = measure(`import * as transport from "${module}";`);
      expect(assessMeasurements({ current, baseline, metrics }).allowed).toBe(
        false,
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a registry subpath that gains a transport in the head grows its importer's capabilities", () => {
  const root = mkdtempSync(path.join(tmpdir(), "ratchet-outbound-registry-"));
  const importer = "apps/api/src/handlers/registry-format.ts";
  const subpath = "packages/business-registries/src/legal-forms.ts";
  const census = "scripts/outbound-transport-census.ts";
  const metrics = RATCHET_METRICS.filter(
    ({ id }) => id === "api-legacy-outbound-transports",
  );
  const write = (file: string, text: string) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  };
  try {
    write(
      "packages/business-registries/package.json",
      JSON.stringify({
        name: "@stll/business-registries",
        exports: { "./legal-forms": "./src/legal-forms.ts" },
      }),
    );
    write(
      importer,
      'import { form } from "@stll/business-registries/legal-forms";\nexport const label = form;\n',
    );
    write(subpath, 'export const form = "s.r.o.";\n');
    write(census, "export const OUTBOUND_TRANSPORT_CENSUS = [];\n");
    const base = scanTree({
      tree: openSourceTree(root, { role: "base" }),
      metrics,
    });
    expect(base.snapshot["api-legacy-outbound-transports"]?.count).toBe(0);

    // The head adds a request to the subpath and lists it in its census;
    // the importer's text is unchanged, so only the graph can tell.
    write(
      subpath,
      'export const form = () => fetch("https://registry.example");\n',
    );
    write(
      census,
      'export const OUTBOUND_TRANSPORT_CENSUS = [{ path: "packages/business-registries/src/legal-forms.ts" }];\n',
    );
    const head = scanTree({
      tree: openSourceTree(root),
      metrics,
      previous: base,
    });
    expect(head.snapshot["api-legacy-outbound-transports"]?.files).toEqual({
      [`${importer}#module:@stll/business-registries/legal-forms`]: 1,
    });
    expect(
      assessMeasurements({
        current: head.snapshot,
        baseline: base.snapshot,
        metrics,
      }).allowed,
    ).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("reusing a prior scan preserves outbound transport results and invalidates on edits", () => {
  const root = mkdtempSync(path.join(tmpdir(), "ratchet-outbound-reuse-"));
  const file = "apps/api/src/handlers/transport-reuse.ts";
  const metrics = RATCHET_METRICS.filter(
    ({ id }) =>
      id === "outbound-indirect-access-exceptions" ||
      id === "api-legacy-outbound-transports",
  );
  try {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), "void fetch(url);\n");
    const first = scanTree({ tree: openSourceTree(root), metrics });
    const reused = scanTree({
      tree: openSourceTree(root, { role: "base" }),
      metrics,
      previous: first,
    });
    expect(reused.snapshot).toEqual(first.snapshot);

    writeFileSync(
      path.join(root, file),
      'import * as http from "node:http";\nvoid http;\n',
    );
    const updatedFresh = scanTree({ tree: openSourceTree(root), metrics });
    const updatedReused = scanTree({
      tree: openSourceTree(root, { role: "base" }),
      metrics,
      previous: first,
    });
    expect(updatedReused.snapshot).toEqual(updatedFresh.snapshot);
    expect(updatedReused.snapshot).not.toEqual(first.snapshot);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("groups actual directives by package, rule and normalized reason across file moves", () => {
  const directive =
    "// oxlint-disable-next-line a/x, b/y -- same reason\nrun();";
  const base = new Map([
    ["apps/web/old.ts", directive],
    ["scripts/gone.ts", "/* oxlint-disable */"],
  ]);
  const head = new Map([
    ["apps/web/new.ts", directive],
    ["apps/web/extra.ts", directive.replace("same reason", "same  reason")],
    [
      "packages/ui/other.ts",
      "// oxlint-disable-next-line a/x -- another reason\nrun();",
    ],
    ["scripts/literal.ts", `const value = ${JSON.stringify(directive)};`],
  ]);
  expect(suppressionTrends({ base, head })).toEqual([
    {
      workspace: "apps/web",
      rule: "a/x",
      reason: "same reason",
      base: 1,
      head: 2,
      delta: 1,
    },
    {
      workspace: "apps/web",
      rule: "b/y",
      reason: "same reason",
      base: 1,
      head: 2,
      delta: 1,
    },
    {
      workspace: "packages/ui",
      rule: "a/x",
      reason: "another reason",
      base: 0,
      head: 1,
      delta: 1,
    },
    {
      workspace: "scripts",
      rule: "*",
      reason: "",
      base: 1,
      head: 0,
      delta: -1,
    },
  ]);
});
