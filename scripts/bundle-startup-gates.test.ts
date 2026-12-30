import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  BASE_NOISE_BYTES,
  type BuiltChunk,
  checkRatchet,
  coldLoadHops,
  evaluateStartup,
  INITIAL_GROWTH_LIMIT_BYTES,
  initialGzipBytes,
  type MergeBase,
  PENDING_MODULE_LIMIT_BYTES,
  PENDING_SLACK_BYTES,
  pendingLayer,
  SHELL_CATALOG_MODULE,
  startupCatalogs,
  startupDeferredModules,
  type StartupGraph,
  startupPageCode,
  startupSummary,
  type StartupTotals,
} from "./bundle-startup-gates";

const UNMEASURED = { type: "unmeasured" } as const satisfies MergeBase;

const evaluate = (
  graph: StartupGraph,
  budget: StartupTotals,
  base: MergeBase = UNMEASURED,
) => evaluateStartup(graph, { budget, base, writeHint: "rebaseline" });

const chunk = (
  fileName: string,
  modules: Record<string, number>,
  rest: Partial<Omit<BuiltChunk, "fileName" | "modules">> = {},
): BuiltChunk => ({
  fileName,
  gzipBytes: 0,
  codeBytes: Object.values(modules).reduce((sum, bytes) => sum + bytes, 0),
  modules: new Map(Object.entries(modules)),
  staticImports: [],
  dynamicImports: [],
  ...rest,
});

const graphOf = (
  initial: readonly BuiltChunk[],
  lazy: readonly BuiltChunk[] = [],
  rest: Partial<
    Pick<StartupGraph, "routes" | "routeComponentBytes" | "moduleImports">
  > = {},
): StartupGraph => ({
  initialChunks: initial.map((c) => c.fileName),
  chunks: new Map([...initial, ...lazy].map((c) => [c.fileName, c])),
  routes: [],
  routeComponentBytes: new Map(),
  moduleImports: new Map(),
  ...rest,
});

describe("initial JS ratchet", () => {
  test("sums the gzip of the initial chunks only", () => {
    const graph = graphOf(
      [
        chunk("index-a.js", {}, { gzipBytes: 500 }),
        chunk("vendor-b.js", {}, { gzipBytes: 9000 }),
      ],
      [chunk("route-c.js", {}, { gzipBytes: 100_000 })],
    );

    expect(initialGzipBytes(graph)).toBe(9500);
  });

  test("fails only past the growth limit and prompts past the same shrink", () => {
    const budget = 1_000_000;
    const status = (measured: number) =>
      checkRatchet({
        measured,
        budget,
        slack: INITIAL_GROWTH_LIMIT_BYTES,
        base: undefined,
      }).status;

    expect(status(budget + INITIAL_GROWTH_LIMIT_BYTES)).toBe("ok");
    expect(status(budget + INITIAL_GROWTH_LIMIT_BYTES + 1)).toBe("over");
    expect(status(budget - INITIAL_GROWTH_LIMIT_BYTES)).toBe("ok");
    expect(status(budget - INITIAL_GROWTH_LIMIT_BYTES - 1)).toBe("shrunk");
  });

  test("an over-budget build fails the run; a shrunk one only notices", () => {
    const over = evaluate(
      graphOf([chunk("index-a.js", {}, { gzipBytes: 20_000 })]),
      { initial: 10_000, pending: 0 },
    );
    const shrunk = evaluate(
      graphOf([chunk("index-a.js", {}, { gzipBytes: 1000 })]),
      { initial: 10_000, pending: 0 },
    );

    expect(over.failures.map((f) => f.title)).toEqual([
      "Initial JS over budget",
    ]);
    expect(shrunk.failures).toEqual([]);
    expect(shrunk.notices).toEqual([expect.stringContaining("rebaseline")]);
  });
});

describe("pending layer", () => {
  test("caps each eager pending view", () => {
    const graph = graphOf([
      chunk("vendor-a.js", {
        "src/routes/a.pending.tsx": PENDING_MODULE_LIMIT_BYTES,
        "src/routes/b.pending.tsx": PENDING_MODULE_LIMIT_BYTES + 1,
      }),
    ]);
    const layer = pendingLayer(graph);

    expect(layer.oversized.map((m) => m.module)).toEqual([
      "src/routes/b.pending.tsx",
    ]);
    expect(layer.totalBytes).toBe(2 * PENDING_MODULE_LIMIT_BYTES + 1);
  });

  test("a pending view in a lazy chunk costs the startup nothing", () => {
    const graph = graphOf(
      [chunk("vendor-a.js", { "src/shell.tsx": 1000 })],
      [chunk("route-b.js", { "src/routes/b.pending.tsx": 50_000 })],
    );

    expect(pendingLayer(graph).modules).toEqual([]);
  });
});

describe("page code at startup", () => {
  test("flags page modules, shared route code and eager route components", () => {
    const graph = graphOf(
      [
        chunk("vendor-a.js", {
          "src/routes/law/coverage.page.tsx": 2000,
          "src/routes/law/-coverage/coverage-page.tsx": 1500,
          "src/routes/contacts.tsx?tsr-shared=1": 300,
          "src/routes/contacts.tsx": 900,
          "src/routes/statutes.tsx": 11_000,
          "src/routes/law/coverage.pending.tsx": 800,
          "src/features/settings/settings-page.tsx": 700,
          "src/routes/empty.page.tsx": 0,
        }),
      ],
      [],
      { routeComponentBytes: new Map([["src/routes/statutes.tsx", 10_500]]) },
    );

    expect(startupPageCode(graph)).toEqual([
      {
        kind: "route-component",
        module: "src/routes/statutes.tsx",
        bytes: 10_500,
      },
      {
        kind: "page-module",
        module: "src/routes/law/coverage.page.tsx",
        bytes: 2000,
      },
      {
        kind: "page-module",
        module: "src/routes/law/-coverage/coverage-page.tsx",
        bytes: 1500,
      },
      {
        kind: "tsr-shared",
        module: "src/routes/contacts.tsx?tsr-shared=1",
        bytes: 300,
      },
    ]);
  });

  test("the same modules in a lazy route chunk are not startup code", () => {
    const graph = graphOf(
      [chunk("vendor-a.js", { "src/routes/law/coverage.tsx": 400 })],
      [
        chunk("coverage-b.js", {
          "src/routes/law/coverage.page.tsx": 20_000,
          "src/routes/law/coverage.tsx?tsr-shared=1": 300,
          "src/routes/law/coverage.tsx?tsr-split=component": 120,
        }),
      ],
    );

    expect(startupPageCode(graph)).toEqual([]);
  });
});

describe("cold-load hops", () => {
  const routeChunk = (dynamicImports: BuiltChunk["dynamicImports"]) =>
    chunk(
      "vendor-a.js",
      { "src/routes/cases.tsx": 900, "src/routes/other.tsx": 900 },
      { dynamicImports },
    );
  const page = chunk("cases-page-b.js", {
    "src/routes/cases/-cases-page.tsx": 60_000,
  });
  const split = chunk("cases-c.js", {
    "src/routes/cases.tsx?tsr-split=component": 200,
  });
  const editor = chunk("editor-d.js", {
    "src/features/editor/editor.tsx": 90_000,
  });

  test("a page loaded with import() outside the route's preloads is a hop", () => {
    const graph = graphOf(
      [
        routeChunk([
          { target: "cases-page-b.js", importer: "src/routes/cases.tsx" },
        ]),
      ],
      [page],
      {
        routes: [
          { id: "/cases", filePath: "src/routes/cases.tsx", preloads: [] },
        ],
      },
    );

    expect(coldLoadHops(graph)).toEqual([
      {
        route: "/cases",
        chunk: "cases-page-b.js",
        module: "src/routes/cases/-cases-page.tsx",
        bytes: 60_000,
      },
    ]);
  });

  test("the same import is no hop once the route preloads the page chunk", () => {
    const graph = graphOf(
      [
        routeChunk([
          { target: "cases-page-b.js", importer: "src/routes/cases.tsx" },
        ]),
      ],
      [page],
      {
        routes: [
          {
            id: "/cases",
            filePath: "src/routes/cases.tsx",
            preloads: ["cases-page-b.js"],
          },
        ],
      },
    );

    expect(coldLoadHops(graph)).toEqual([]);
  });

  test("a split component chunk missing from the preloads is a hop", () => {
    const graph = graphOf(
      [
        routeChunk([
          { target: "cases-c.js", importer: "src/routes/cases.tsx" },
        ]),
      ],
      [split],
      {
        routes: [
          { id: "/cases", filePath: "src/routes/cases.tsx", preloads: [] },
        ],
      },
    );

    expect(coldLoadHops(graph).map((hop) => hop.module)).toEqual([
      "src/routes/cases.tsx?tsr-split=component",
    ]);
  });

  test("a hop through a re-export facade names the chunk holding the page", () => {
    const facade = chunk(
      "cases-page-facade-e.js",
      {},
      { staticImports: ["cases-page-b.js"] },
    );
    const graph = graphOf(
      [
        routeChunk([
          {
            target: "cases-page-facade-e.js",
            importer: "src/routes/cases.tsx",
          },
        ]),
      ],
      [facade, page],
      {
        routes: [
          { id: "/cases", filePath: "src/routes/cases.tsx", preloads: [] },
        ],
      },
    );

    expect(coldLoadHops(graph).map((hop) => hop.chunk)).toEqual([
      "cases-page-b.js",
    ]);
  });

  test("a page behind a wrapper chunk or a chain of facades is still a hop", () => {
    // The target has code of its own and imports the page chunk statically.
    const wrapper = chunk(
      "cases-entry-f.js",
      { "src/features/cases/entry.ts": 300 },
      { staticImports: ["cases-facade-g.js"] },
    );
    const facadeOne = chunk(
      "cases-facade-g.js",
      {},
      {
        staticImports: ["cases-facade-h.js"],
      },
    );
    const facadeTwo = chunk(
      "cases-facade-h.js",
      {},
      {
        staticImports: ["cases-page-b.js", "cases-entry-f.js"],
      },
    );
    const graph = graphOf(
      [
        routeChunk([
          { target: "cases-entry-f.js", importer: "src/routes/cases.tsx" },
        ]),
      ],
      [wrapper, facadeOne, facadeTwo, page],
      {
        routes: [
          { id: "/cases", filePath: "src/routes/cases.tsx", preloads: [] },
        ],
      },
    );

    expect(coldLoadHops(graph).map((hop) => hop.chunk)).toEqual([
      "cases-page-b.js",
    ]);
  });

  test("the walk stops at a chunk the document already preloads", () => {
    const wrapper = chunk(
      "cases-entry-f.js",
      { "src/features/cases/entry.ts": 300 },
      { staticImports: ["vendor-a.js"] },
    );
    const shell = chunk(
      "vendor-a.js",
      { "src/routes/cases.tsx": 900, "src/routes/law/coverage.page.tsx": 2000 },
      {
        dynamicImports: [
          { target: "cases-entry-f.js", importer: "src/routes/cases.tsx" },
        ],
      },
    );
    const graph = graphOf([shell], [wrapper], {
      routes: [
        {
          id: "/cases",
          filePath: "src/routes/cases.tsx",
          preloads: ["vendor-a.js"],
        },
      ],
    });

    // The preloaded shell holds a page module, but nothing waits for it.
    expect(coldLoadHops(graph)).toEqual([]);
  });

  describe("an import() in the page or what it imports", () => {
    const pageModule = "src/routes/-cases.page.tsx";
    const helper = "src/routes/-cases/member-loader.ts";
    const unrelated = "src/routes/-other.page.tsx";
    const memberPage = chunk("cases-member-f.js", {
      "src/routes/-cases/member-page.tsx": 40_000,
    });
    const componentChunk = (
      imports: BuiltChunk["dynamicImports"],
    ): BuiltChunk =>
      chunk(
        "cases-c.js",
        {
          "src/routes/cases.tsx?tsr-split=component": 200,
          [pageModule]: 3000,
          [helper]: 300,
          [unrelated]: 3000,
        },
        { dynamicImports: imports },
      );
    const routes = [
      {
        id: "/cases",
        filePath: "src/routes/cases.tsx",
        preloads: ["cases-c.js"],
      },
    ];
    const moduleImports = new Map([
      ["src/routes/cases.tsx?tsr-split=component", [pageModule]],
      [pageModule, [helper]],
    ]);

    test("from the page module is a hop", () => {
      const graph = graphOf(
        [],
        [
          componentChunk([
            { target: "cases-member-f.js", importer: pageModule },
          ]),
          memberPage,
        ],
        { routes, moduleImports },
      );

      expect(coldLoadHops(graph).map((hop) => hop.module)).toEqual([
        "src/routes/-cases/member-page.tsx",
      ]);
    });

    test("from a module the page imports statically is a hop", () => {
      const graph = graphOf(
        [],
        [
          componentChunk([{ target: "cases-member-f.js", importer: helper }]),
          memberPage,
        ],
        { routes, moduleImports },
      );

      expect(coldLoadHops(graph).map((hop) => hop.route)).toEqual(["/cases"]);
    });

    test("from a page the component does not reach is not this route's hop", () => {
      const graph = graphOf(
        [],
        [
          componentChunk([
            { target: "cases-member-f.js", importer: unrelated },
          ]),
          memberPage,
        ],
        { routes, moduleImports },
      );

      expect(coldLoadHops(graph)).toEqual([]);
    });
  });

  test("a lazy feature and another route's import are not this route's page", () => {
    const graph = graphOf(
      [
        routeChunk([
          {
            target: "editor-d.js",
            importer: "src/routes/cases.tsx?tsr-split=component",
          },
          { target: "cases-page-b.js", importer: "src/routes/other.tsx" },
          { target: "cases-page-b.js", importer: undefined },
        ]),
      ],
      [page, editor],
      {
        routes: [
          { id: "/cases", filePath: "src/routes/cases.tsx", preloads: [] },
        ],
      },
    );

    expect(coldLoadHops(graph)).toEqual([]);
  });
});

describe("page code and hops", () => {
  const offending = graphOf(
    [
      chunk(
        "vendor-a.js",
        {
          "src/routes/cases.tsx": 900,
          "src/routes/law/coverage.page.tsx": 2000,
        },
        {
          dynamicImports: [
            { target: "cases-page-b.js", importer: "src/routes/cases.tsx" },
            { target: "cases-help-c.js", importer: "src/routes/cases.tsx" },
          ],
        },
      ),
    ],
    [
      chunk("cases-page-b.js", { "src/routes/cases/-cases-page.tsx": 60_000 }),
      chunk("cases-help-c.js", { "src/routes/cases/help.page.tsx": 9000 }),
    ],
    {
      routes: [
        { id: "/cases", filePath: "src/routes/cases.tsx", preloads: [] },
      ],
    },
  );

  test("every offender fails, each late page of a route on its own", () => {
    const result = evaluate(offending, { initial: 0, pending: 0 });

    expect(result.failures.map((f) => f.title)).toEqual([
      "Page code at startup: src/routes/law/coverage.page.tsx",
      "Extra cold-load hop: /cases",
      "Extra cold-load hop: /cases",
    ]);
    expect(result.hops.map((hop) => hop.module)).toEqual([
      "src/routes/cases/-cases-page.tsx",
      "src/routes/cases/help.page.tsx",
    ]);
  });

  test("a build without offenders passes", () => {
    const clean = graphOf([chunk("vendor-a.js", { "src/shell.tsx": 900 })]);

    expect(evaluate(clean, { initial: 0, pending: 0 }).failures).toEqual([]);
  });

  test("the job summary shows the totals and each offender", () => {
    const summary = startupSummary(
      evaluate(offending, { initial: 0, pending: 0 }),
    );

    expect(summary).toContain("| Page code at startup | 1 | 0 | **fail** |");
    expect(summary).toContain("| Cold-load hops | 2 | 0 | **fail** |");
    expect(summary).toContain(
      "| `src/routes/law/coverage.page.tsx` | page-module | 2.0 KiB |",
    );
    expect(summary).toContain(
      "| `/cases` loads `src/routes/cases/-cases-page.tsx` | cold-load hop | 58.6 KiB |",
    );
  });
});

describe("message catalogs at startup", () => {
  const catalogs = graphOf(
    [
      chunk("vendor-a.js", {
        [SHELL_CATALOG_MODULE]: 4000,
        "src/i18n/namespaces/en/billing.json": 3000,
        "src/i18n/langs/en.json": 90_000,
        "src/features/case-law/citation-check/i18n/langs/en.json": 500,
      }),
    ],
    [chunk("lazy-b.js", { "src/i18n/namespaces/cs/chat.json": 7000 })],
  );

  test("flags every eager catalog but the English shell", () => {
    expect(startupCatalogs(catalogs)).toEqual([
      { module: "src/i18n/langs/en.json", bytes: 90_000 },
      { module: "src/i18n/namespaces/en/billing.json", bytes: 3000 },
    ]);
  });

  test("an eager catalog fails the run and shows in the summary", () => {
    const evaluation = evaluate(catalogs, { initial: 0, pending: 0 });

    expect(evaluation.failures.map((f) => f.title)).toEqual([
      "Message catalog at startup: src/i18n/langs/en.json",
      "Message catalog at startup: src/i18n/namespaces/en/billing.json",
    ]);
    const summary = startupSummary(evaluation);
    expect(summary).toContain(
      "| Message catalogs at startup | 2 | 0 | **fail** |",
    );
    expect(summary).toContain(
      "| `src/i18n/langs/en.json` | message catalog | 87.9 KiB |",
    );
  });

  test("the shell alone, and catalogs in lazy chunks, pass", () => {
    const shell = graphOf(
      [chunk("vendor-a.js", { [SHELL_CATALOG_MODULE]: 4000 })],
      [chunk("lazy-b.js", { "src/i18n/langs/cs.json": 90_000 })],
    );

    expect(evaluate(shell, { initial: 0, pending: 0 }).failures).toEqual([]);
  });
});

describe("deferred boot modules at startup", () => {
  test("flags auth-client and vendor-base-ui-deferred in initialChunks and allows them in lazy chunks", () => {
    const offending = graphOf([
      chunk("vendor-a.js", { "src/lib/auth-client.ts": 12_000 }),
      chunk("vendor-base-ui-deferred-AbCd1234.js", {
        "node_modules/@base-ui/react/select/index.mjs": 30_000,
      }),
    ]);

    expect(startupDeferredModules(offending)).toEqual([
      {
        target: "vendor-base-ui-deferred-AbCd1234.js",
        kind: "deferred-chunk",
        bytes: 30_000,
      },
      {
        target: "src/lib/auth-client.ts",
        kind: "deferred-module",
        bytes: 12_000,
      },
    ]);

    const evaluation = evaluate(offending, { initial: 0, pending: 0 });
    expect(evaluation.failures.map((f) => f.title)).toEqual([
      "Deferred boot target at startup: vendor-base-ui-deferred-AbCd1234.js",
      "Deferred boot target at startup: src/lib/auth-client.ts",
    ]);
    expect(startupSummary(evaluation)).toContain(
      "| Deferred boot modules at startup | 2 | 0 | **fail** |",
    );

    const clean = graphOf(
      [chunk("vendor-a.js", { "src/shell.tsx": 4000 })],
      [
        chunk("auth-client-AbCd1234.js", { "src/lib/auth-client.ts": 12_000 }),
        chunk("vendor-base-ui-deferred-AbCd1234.js", {
          "node_modules/@base-ui/react/select/index.mjs": 30_000,
        }),
      ],
    );
    expect(evaluate(clean, { initial: 0, pending: 0 }).failures).toEqual([]);
  });

  test("aggregates deferred package segments in initialChunks", () => {
    const offending = graphOf([
      chunk("vendor-a.js", {
        "../../node_modules/.bun/@tanstack+react-hotkeys@0.42.1/node_modules/@tanstack/react-hotkeys/dist/index.mjs": 2400,
        "../../node_modules/.bun/@tanstack+react-hotkeys@0.42.1/node_modules/@tanstack/react-hotkeys/dist/provider.mjs": 1100,
        "../../packages/text-normalize/src/unaccent-rules.ts": 9000,
      }),
    ]);

    expect(startupDeferredModules(offending)).toEqual([
      {
        target: "packages/text-normalize/src/unaccent-rules.ts",
        kind: "deferred-module",
        bytes: 9000,
      },
      {
        target: "@tanstack/react-hotkeys",
        kind: "deferred-module",
        bytes: 3500,
      },
    ]);
  });

  test("language names stay with the pickers while codes can load at startup", () => {
    const names = "../../packages/locales/src/languages.ts";
    const codes = "../../packages/locales/src/language-codes.ts";
    const startup = (modules: Record<string, number>) =>
      startupDeferredModules(graphOf([chunk("vendor.js", modules)]));
    expect(startup({ [codes]: 1200, [names]: 12_500 })).toEqual([
      {
        target: "packages/locales/src/languages.ts",
        kind: "deferred-module",
        bytes: 12_500,
      },
    ]);
    expect(startup({ [codes]: 1200 })).toEqual([]);
  });

  test("flags the API contract's index and allows the subpaths startup needs", () => {
    const contract = "packages/api-contract/src";
    const offending = graphOf([
      chunk("vendor-a.js", {
        [`../../${contract}/index.ts`]: 7000,
        [`../../${contract}/resource-ref.ts`]: 2400,
      }),
    ]);

    expect(startupDeferredModules(offending)).toEqual([
      {
        target: `${contract}/index.ts`,
        kind: "deferred-module",
        bytes: 7000,
      },
    ]);
  });

  test("a deferred package may enter startup only through its leaf modules", () => {
    const startup = (modules: Record<string, number>) =>
      startupDeferredModules(graphOf([chunk("vendor-a.js", modules)]));

    expect(
      startup({
        "../../packages/legal-ast/src/document-window-budget.ts": 60,
        "../../packages/money/src/cents.ts": 120,
        "../../packages/money/src/display.ts": 1500,
        "../../packages/money/src/minor-unit-amount.ts": 60,
      }),
    ).toEqual([]);
    expect(
      startup({
        "../../packages/legal-ast/src/document-ast.ts": 6500,
        "../../packages/legal-ast/src/inline.ts": 3200,
        "../../packages/money/src/format.ts": 6100,
        "../../node_modules/.bun/@noble+hashes@2.5.0/node_modules/@noble/hashes/legacy.js": 3700,
        "../../packages/api-contract/src/statute-identity.ts": 8000,
      }),
    ).toEqual([
      { target: "@stll/legal-ast", kind: "deferred-module", bytes: 9700 },
      {
        target: "packages/api-contract/src/statute-identity.ts",
        kind: "deferred-module",
        bytes: 8000,
      },
      { target: "@stll/money", kind: "deferred-module", bytes: 6100 },
      { target: "@noble/hashes", kind: "deferred-module", bytes: 3700 },
    ]);
  });
});

describe("pending layer ratchet", () => {
  const COMMITTED = 200_000;

  /** A startup build whose pending views add up to `total` bytes. */
  const buildWith = (total: number): StartupGraph =>
    graphOf([
      chunk("vendor-a.js", {
        "src/routes/a.pending.tsx": PENDING_MODULE_LIMIT_BYTES,
        "src/shell.pending.tsx": total - PENDING_MODULE_LIMIT_BYTES,
        "src/shell.tsx": 90_000,
      }),
    ]);

  const evaluatePending = (total: number, committed = COMMITTED) =>
    evaluate(buildWith(total), { initial: 0, pending: committed });

  const pendingFailures = (result: ReturnType<typeof evaluateStartup>) =>
    result.failures.filter((f) => f.title.startsWith("Pending layer"));

  test("growth within the slack passes", () => {
    const result = evaluatePending(COMMITTED + PENDING_SLACK_BYTES);

    expect(result.pendingBudget.status).toBe("ok");
    expect(pendingFailures(result)).toEqual([]);
  });

  test("growth past the slack fails and asks for a justified re-anchor", () => {
    expect(
      pendingFailures(evaluatePending(COMMITTED + PENDING_SLACK_BYTES + 1)),
    ).toEqual([
      {
        title: "Pending layer over budget",
        message: expect.stringContaining(
          "re-anchor `pending` with `rebaseline` and state why",
        ),
      },
    ]);
  });

  test("a shrink past the slack passes and asks for the lower total", () => {
    const result = evaluatePending(COMMITTED - 10_000);

    expect(result.pendingBudget.status).toBe("shrunk");
    expect(pendingFailures(result)).toEqual([]);
    expect(result.notices).toEqual([
      expect.stringContaining("shrank to 185.5 KiB"),
    ]);
  });

  test("a re-anchored total is the budget the summary names", () => {
    const reanchored = COMMITTED + 50_000;
    const result = evaluatePending(reanchored, reanchored);

    expect(pendingFailures(result)).toEqual([]);
    expect(startupSummary(result)).toContain(
      "| 244.1 KiB + 1.0 KiB, 6.0 KiB each |",
    );
  });
});

describe("merge-base comparison", () => {
  const BUDGET = 1_000_000;
  const LIMIT = BUDGET + INITIAL_GROWTH_LIMIT_BYTES;

  /** A startup build whose initial chunks gzip to `bytes`. */
  const buildOf = (bytes: number): StartupGraph =>
    graphOf([
      chunk("index-a.js", { "src/shell.tsx": 900 }, { gzipBytes: bytes }),
    ]);

  const measuredBase = (initial: number): MergeBase => ({
    type: "measured",
    totals: { initial, pending: 0 },
  });

  const judge = (head: number, base: MergeBase = UNMEASURED) =>
    evaluate(buildOf(head), { initial: BUDGET, pending: 0 }, base);

  test("a build under budget passes without measuring the merge base", () => {
    const result = judge(LIMIT);

    expect(result.verdict).toBe("pass");
    expect(result.warnings).toEqual([]);
  });

  test("a build over budget asks for its merge base before failing", () => {
    const result = judge(LIMIT + 1);

    expect(result.verdict).toBe("measure-base");
    expect(result.failures.map((f) => f.title)).toEqual([
      "Initial JS over budget",
    ]);
  });

  test("an unchanged build over budget passes with a warning", () => {
    const main = LIMIT + 600;
    const result = judge(main + 3, measuredBase(main));

    expect(result.verdict).toBe("pass");
    expect(result.initial.status).toBe("inherited");
    expect(result.failures).toEqual([]);
    expect(result.warnings).toEqual([
      expect.stringContaining("already at the merge base"),
    ]);
    expect(startupSummary(result)).toContain(
      "| pass: over at the merge base (985.1 KiB), not grown |",
    );
  });

  test("the largest measured noise between unchanged builds passes", () => {
    const main = LIMIT + 600;
    const MEASURED_NOISE_BYTES = 33;

    expect(MEASURED_NOISE_BYTES).toBeLessThan(BASE_NOISE_BYTES);
    expect(judge(main + MEASURED_NOISE_BYTES, measuredBase(main)).verdict).toBe(
      "pass",
    );
    expect(judge(main + BASE_NOISE_BYTES, measuredBase(main)).verdict).toBe(
      "pass",
    );
  });

  test("a build that grows past an over-budget merge base fails", () => {
    const main = LIMIT + 600;
    const result = judge(main + BASE_NOISE_BYTES + 1, measuredBase(main));

    expect(result.verdict).toBe("fail");
    expect(result.warnings).toEqual([]);
    expect(result.failures).toEqual([
      {
        title: "Initial JS over budget",
        message: expect.stringContaining(
          `This change adds ${BASE_NOISE_BYTES + 1} B over its merge base`,
        ),
      },
    ]);
  });

  test("a change that pushes main over the limit fails on its own growth", () => {
    const result = judge(LIMIT + 2000, measuredBase(LIMIT - 2000));

    expect(result.verdict).toBe("fail");
  });

  test("other failures fail at once, without measuring the merge base", () => {
    const graph = graphOf([
      chunk(
        "index-a.js",
        { "src/routes/law/coverage.page.tsx": 2048 },
        { gzipBytes: LIMIT + 1 },
      ),
    ]);

    expect(evaluate(graph, { initial: BUDGET, pending: 0 }).verdict).toBe(
      "fail",
    );
  });

  test("an unchanged pending layer over its total passes with a warning", () => {
    const graph = graphOf([
      chunk("vendor-a.js", {
        "src/a.pending.tsx": PENDING_MODULE_LIMIT_BYTES,
        "src/b.pending.tsx": PENDING_MODULE_LIMIT_BYTES,
      }),
    ]);
    const total = 2 * PENDING_MODULE_LIMIT_BYTES;
    const budget = { initial: 0, pending: total - PENDING_SLACK_BYTES - 1 };

    expect(evaluate(graph, budget).verdict).toBe("measure-base");
    expect(
      evaluate(graph, budget, {
        type: "measured",
        totals: { initial: 0, pending: total },
      }).verdict,
    ).toBe("pass");
    expect(
      evaluate(graph, budget, {
        type: "measured",
        totals: { initial: 0, pending: total - BASE_NOISE_BYTES - 1 },
      }).verdict,
    ).toBe("fail");
  });

  test("only a change's own growth past the noise fails an over-budget total", async () => {
    await assertProperty(
      "only a change's own growth past the noise fails an over-budget total",
      fc.property(
        fc.integer({ min: 0, max: 2_000_000 }),
        fc.integer({ min: 0, max: 64 * 1024 }),
        fc.integer({ min: 0, max: 2_000_000 }),
        fc.integer({ min: -64 * 1024, max: 64 * 1024 }),
        (budget, slack, base, growth) => {
          const measured = Math.max(0, base + growth);
          const { status } = checkRatchet({ measured, budget, slack, base });
          const overLimit = measured > budget + slack;
          const grew = measured - base > BASE_NOISE_BYTES;

          expect(status === "over").toBe(overLimit && grew);
          expect(status === "inherited").toBe(overLimit && !grew);
          // Without a merge base the committed budget is absolute.
          expect(
            checkRatchet({ measured, budget, slack, base: undefined })
              .status === "over",
          ).toBe(overLimit);
        },
      ),
    );
  });
});
