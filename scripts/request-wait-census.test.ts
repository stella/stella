import { afterAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { compareCodeUnit } from "@stll/collation";

import { EDGE_RESPONSE_LIMIT_MS } from "../apps/api/src/lib/load/request-time-limits.ts";
import {
  parseSource,
  staticPropertyName,
  walk,
} from "../packages/scripts/src/syntax-tree.ts";
import {
  createRequestWaitCensus,
  isRouteTable,
  lateStoresIn,
  type RequestWait,
} from "./request-wait-census.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const API_ROOT = path.join(REPO_ROOT, "apps/api/src");
const WEB_ROOT = path.join(REPO_ROOT, "apps/web/src");

/** What the web and the CLI wait for a route that declares nothing. */
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

/** Tools run inside a conversation's own run, never inside one request. */
const NOT_FOLLOWED = ["mcp/", "handlers/chat/tools/"];

/**
 * Shared modules whose limit is a ceiling for the largest object or the
 * slowest provider; the request around them keeps its own, shorter one. A
 * module is named whole, or with the one limit that is such a ceiling.
 */
const TRANSPORT_CEILINGS: ReadonlySet<string> = new Set([
  "handlers/chat/upload-files.ts",
  "handlers/dictation/elevenlabs-provider.ts",
  "handlers/dictation/provider.ts",
  // Reads the stored object of the largest upload; the handler has no budget
  // for its whole request yet.
  "handlers/uploads/update.ts#FINALIZE_CLAIM_TIMEOUT_MS",
  "lib/document-translation/ai.ts",
  "lib/entities/create-from-buffer.ts",
  "lib/entity-versions/create-entity-version-from-buffer.ts",
  "lib/file-delivery/store.ts",
  "lib/files/existing-object.ts",
  "lib/openai-compatible/transport.ts",
  "lib/s3.ts",
  "lib/workflow/ai-generate-batch.ts",
]);

/** Limits no request waits for, each with what it bounds instead. */
const BOUNDS_NO_REQUEST: ReadonlyMap<string, string> = new Map([
  ["lib/dev-otp-store.ts#TTL_MS", "how long a code of the local stack is kept"],
  [
    "lib/dictation/kept-transcript-delete.ts#KEPT_TRANSCRIPT_DELETE_TIMEOUT_MS",
    "a deletion that goes on after the dictation is answered",
  ],
  [
    "lib/legal-search/corpus-index-client.ts#SETTLEMENT_SCAN_TIMEOUT_MS",
    "a maintenance read on the client that also searches",
  ],
  [
    "lib/observability/failure-shadow.ts#AGGREGATE_WINDOW_MS",
    "when counted failures are next logged",
  ],
  ["lib/s3-presign.ts#CLIENT_MAX_AGE_MS", "the age of a cached client"],
]);

/** The same ceiling, named by a handler that reads a stored file itself. */
const TRANSPORT_CEILING_NAME = "#OBJECT_READ_TIMEOUT_MS";

/** Handlers that answer first and go on in a stream or a background run. */
const ANSWERS_BEFORE_WORK: ReadonlySet<string> = new Set([
  "handlers/case-law/analysis/generate.ts",
  "handlers/case-law/research/answers-run.ts",
  "handlers/chat/send-message.ts",
  "handlers/document-reviews/propose-positions-stream.ts",
  "handlers/library/editions/create.ts",
  "handlers/library/editions/readings/create.ts",
  "handlers/library/imports/create.ts",
  "handlers/sanctions/search.ts",
  "handlers/sanctions/search.ts#createPublicSanctionsSearchHandler",
]);

/**
 * Handlers that hold one request longer than the network edge does. Each is
 * waiting to become a background run. The list only shrinks: new work of this
 * length starts as a run.
 */
const LONGER_THAN_THE_EDGE: readonly string[] = [
  "handlers/bilingual-translations/prepare.ts",
  "handlers/contacts/business-registries/filings/deliveries/create.ts",
  "handlers/dictation/member-recording-cleanup.ts",
  "handlers/dictation/recording-cleanup.ts",
  "handlers/document-reviews/propose-positions.ts",
  "handlers/documents/compare.ts",
  "handlers/entities/pdf-signing-signature.ts",
  "handlers/library/imports/uploads/commits/create.ts",
  "handlers/library/imports/uploads/previews/create.ts",
  "handlers/lists/verifications/claim-rechecks/bulk/create.ts",
  "handlers/lists/verifications/claim-rechecks/create.ts",
  "handlers/sharepoint/links/create.ts",
  "handlers/sharepoint/links/push.ts",
  "handlers/skills/drafts/generate.ts",
  "handlers/skills/from-chat/draft.ts",
  "handlers/skills/proposals/from-comments/create.ts",
  "handlers/skills/proposals/suggest-improvements/create.ts",
  "handlers/workspaces/generate-bounding-boxes.ts",
];

/** One wait per page or per part of a file, one after another. */
const REPEATS_ITS_WAIT: ReadonlySet<string> = new Set([
  "handlers/sharepoint/links/create.ts",
  "handlers/workspaces/generate-bounding-boxes.ts",
]);

const census = createRequestWaitCensus({
  root: API_ROOT,
  alias: "@/api/",
  stopAt: NOT_FOLLOWED,
});

const mounted = new Map(
  [...new Bun.Glob("handlers/**/*.ts").scanSync(API_ROOT)]
    .filter(isRouteTable)
    .flatMap((table) => census.handlersOf(path.join(API_ROOT, table)))
    .map((handler) => [handler.id, handler]),
);
const reached = [...mounted.values()].map((handler) => ({
  handler: handler.id,
  ...census.waitsOf(handler),
}));

const boundsRequest = ({ site }: RequestWait) => !BOUNDS_NO_REQUEST.has(site);

const isTransport = ({ file, site }: RequestWait) =>
  TRANSPORT_CEILINGS.has(file) ||
  TRANSPORT_CEILINGS.has(site) ||
  site.endsWith(TRANSPORT_CEILING_NAME);

const handlers = reached
  .filter(({ handler }) => !ANSWERS_BEFORE_WORK.has(handler))
  .map(({ handler, waits, budgetMs, declaredMs }) => ({
    handler,
    budgetMs,
    declaredMs,
    longest: waits
      .filter((wait) => boundsRequest(wait) && !isTransport(wait))
      .toSorted((left, right) => right.ms - left.ms)
      .at(0),
  }));

test("every exemption still covers a wait longer than the default", () => {
  const long = reached.flatMap(({ handler, waits }) =>
    waits
      .filter(({ ms }) => ms > DEFAULT_REQUEST_TIMEOUT_MS)
      .map((wait) => ({ handler, wait })),
  );
  const files = new Set(long.map(({ wait }) => wait.file));
  const sites = new Set(long.map(({ wait }) => wait.site));
  const early = new Set(
    long
      .filter(({ wait }) => boundsRequest(wait) && !isTransport(wait))
      .map(({ handler }) => handler),
  );
  expect({
    ceilings: [...TRANSPORT_CEILINGS].filter(
      (ceiling) => !files.has(ceiling) && !sites.has(ceiling),
    ),
    answers: [...ANSWERS_BEFORE_WORK].filter((file) => !early.has(file)),
    elsewhere: [...BOUNDS_NO_REQUEST.keys()].filter((site) => !sites.has(site)),
  }).toEqual({ ceilings: [], answers: [], elsewhere: [] });
});

test("a handler takes every wait beyond the default from its request budget", () => {
  const refused = handlers.flatMap(
    ({ handler, budgetMs, declaredMs, longest }) => {
      if (LONGER_THAN_THE_EDGE.includes(handler)) {
        return [];
      }
      if (longest !== undefined && longest.ms > DEFAULT_REQUEST_TIMEOUT_MS) {
        return [
          `${handler} waits ${String(longest.ms)} ms of its own at ${longest.site}`,
        ];
      }
      if (declaredMs !== undefined && budgetMs === undefined) {
        return [`${handler} declares a time and creates no budget`];
      }
      return budgetMs !== undefined &&
        budgetMs >= (declaredMs ?? DEFAULT_REQUEST_TIMEOUT_MS)
        ? [`${handler} works longer than its callers wait`]
        : [];
    },
  );
  expect(
    refused.toSorted(compareCodeUnit),
    "create one request budget first, take the wait from it, and declare requestTimeoutMs: requestTimeoutFor(<its workMs>)",
  ).toEqual([]);
});

test("a handler stores and queues only through the budget its waits came from", () => {
  const late = [...new Bun.Glob("handlers/**/*.ts").scanSync(API_ROOT)]
    .filter((file) => !file.endsWith(".test.ts"))
    .flatMap((file) => {
      const text = readFileSync(path.join(API_ROOT, file), "utf-8");
      return /createRequestBudget\(|RequestBudget\b/u.test(text)
        ? lateStoresIn(parseSource(file, text)).map(
            (line) => `${file}:${String(line)}`,
          )
        : [];
    });
  expect(
    late,
    "after the first wait, run it through budget.store, budget.read or budget.finish",
  ).toEqual([]);
});

test("no further handler holds a request longer than the network edge", () => {
  const longer = new Set(
    handlers.flatMap(({ handler, declaredMs = 0, longest }) =>
      REPEATS_ITS_WAIT.has(handler) ||
      Math.max(declaredMs, longest?.ms ?? 0) > EDGE_RESPONSE_LIMIT_MS
        ? [handler]
        : [],
    ),
  );
  expect(
    [...longer].toSorted(compareCodeUnit),
    "longer work is a background run; take a handler off the list once it is one",
  ).toEqual([...LONGER_THAN_THE_EDGE]);
});

test("a call of the web client states its limit where the client reads it", () => {
  const misplaced = [...new Bun.Glob("**/*.{ts,tsx}").scanSync(WEB_ROOT)]
    .filter((file) => !/\.test\.tsx?$/u.test(file))
    .flatMap((file) => {
      const text = readFileSync(path.join(WEB_ROOT, file), "utf-8");
      if (!/fetch:\s*\{[^}]*AbortSignal\.timeout/u.test(text)) {
        return [];
      }
      const source = parseSource(file, text);
      const found: string[] = [];
      walk(source.program, (node, ancestors) => {
        if (
          node.type === "Property" &&
          ancestors.at(-1)?.type === "ObjectExpression" &&
          staticPropertyName(node) === "signal" &&
          text.slice(node.value.start).startsWith("AbortSignal.timeout(")
        ) {
          const holder = ancestors.at(-2);
          if (
            holder?.type === "Property" &&
            staticPropertyName(holder) === "fetch"
          ) {
            found.push(`${file}:${String(source.locate(node.start).line)}`);
          }
        }
      });
      return found;
    });
  expect(
    misplaced,
    "a signal cannot lengthen the client's own limit; use fetch: { timeoutMs }",
  ).toEqual([]);
});

describe("what the census finds", () => {
  const trees: string[] = [];
  afterAll(() => {
    for (const tree of trees) {
      rmSync(tree, { recursive: true });
    }
  });

  const readTree = (files: Readonly<Record<string, string>>) => {
    const root = mkdtempSync(path.join(tmpdir(), "request-waits-"));
    trees.push(root);
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      writeFileSync(path.join(root, file), text);
    }
    const found = createRequestWaitCensus({ root, alias: "@/", stopAt: [] });
    return Object.keys(files)
      .filter(isRouteTable)
      .flatMap((table) => found.handlersOf(path.join(root, table)))
      .map((handler) => {
        const { budgetMs, declaredMs, waits } = found.waitsOf(handler);
        return {
          id: handler.id,
          budgetMs,
          declaredMs,
          waits: waits.map(({ ms }) => ms),
        };
      });
  };

  const waitsIn = (body: string) =>
    readTree({
      "handlers/a/routes.ts": 'import a from "./a";\nroutes(a);',
      "handlers/a/a.ts": `const LIMIT_MS = 45_000;\nexport default async () => {\n${body}\n};`,
    }).flatMap(({ waits }) => waits);

  for (const table of ["route", "routes", "run-route", "route-table"]) {
    test(`a handler mounted by ${table}.ts`, () => {
      expect(
        readTree({
          [`handlers/a/${table}.ts`]: 'import a from "./a";\nroutes(a);',
          "handlers/a/a.ts": "export default () => ({ timeoutMs: 45_000 });",
        }),
      ).toMatchObject([{ id: "handlers/a/a.ts", waits: [45_000] }]);
    });
  }

  test("a handler imported by name", () => {
    expect(
      readTree({
        "handlers/a/routes.ts": 'import { read } from "./a";\nroutes(read);',
        "handlers/a/a.ts": "export const read = { timeoutMs: 45_000 };",
      }),
    ).toMatchObject([{ id: "handlers/a/a.ts#read", waits: [45_000] }]);
  });

  test("a handler declared in its route table", () => {
    expect(
      readTree({
        "handlers/a/routes.ts":
          "const read = createSafeRootHandler(config, () => ({ timeoutMs: 45_000 }));",
      }),
    ).toMatchObject([{ id: "handlers/a/routes.ts#read", waits: [45_000] }]);
  });

  test("a wait in a module passed on whole", () => {
    expect(
      readTree({
        "handlers/a/routes.ts": 'import a from "./a";\nroutes(a);',
        "handlers/a/a.ts":
          'import { work } from "@/lib/all";\nexport default () => work();',
        "lib/all.ts": 'export * from "./work";',
        "lib/work.ts": "export const work = () => ({ timeoutMs: 45_000 });",
      }),
    ).toMatchObject([{ waits: [45_000] }]);
  });

  test("a limit that a package states, and no wait of the package's own", () => {
    expect(
      readTree({
        "node_modules/@stll/limits/package.json":
          '{ "name": "@stll/limits", "exports": { ".": "./index.ts" } }',
        "node_modules/@stll/limits/index.ts": 'export * from "./limits";',
        "node_modules/@stll/limits/limits.ts":
          "export const LIMIT_MS = 45_000;\nexport const work = () => ({ timeoutMs: 70_000 });",
        "handlers/a/routes.ts": 'import a from "./a";\nroutes(a);',
        "handlers/a/a.ts":
          'import { LIMIT_MS, work } from "@stll/limits";\nexport default () => work({ timeoutMs: LIMIT_MS });',
      }),
    ).toMatchObject([{ id: "handlers/a/a.ts", waits: [45_000] }]);
  });

  test("a timer and a pause", () => {
    expect(waitsIn("setTimeout(done, LIMIT_MS);")).toEqual([45_000]);
    expect(waitsIn("await Bun.sleep(LIMIT_MS);")).toEqual([45_000]);
  });

  test("a loop that goes on until its time is up", () => {
    expect(
      waitsIn(
        "for (const item of items) { if (performance.now() - startedAt > LIMIT_MS) { break; } }",
      ),
    ).toEqual([45_000]);
    expect(
      waitsIn(
        "const deadline = Date.now() + LIMIT_MS;\nwhile (Date.now() < deadline) { step(); }",
      ),
    ).toEqual([45_000]);
  });

  test("the age of a stored value is no wait", () => {
    expect(
      waitsIn("if (Date.now() - stored.at > LIMIT_MS) { refresh(); }"),
    ).toEqual([]);
  });

  describe("work on the database after a wait", () => {
    const lateIn = (body: string) =>
      lateStoresIn(
        parseSource(
          "a.ts",
          `const run = async ({ safeDb }) => {\nconst budget = createRequestBudget({ workMs });\nawait safeDb(load);\nawait read({ signal: budget.signal, safeDb });\n${body}\n};`,
        ),
      );
    const LATE = [5];

    test("a function that is handed the budget follows it as its creator does", () => {
      const handedIn = (parameter: string) =>
        lateStoresIn(
          parseSource(
            "a.ts",
            `type Options = { budget: RequestBudget; target: Target };\nconst run = async (${parameter}) => {\nconst lookup = { safeDb: target.safeDb, id };\nawait find(lookup);\nawait read(budget.signal);\nawait find(lookup);\nawait save({ rows, ...lookup });\nawait budget.store(async () => await save(target));\n};`,
          ),
        );
      expect(handedIn("{ budget, target }: Options")).toEqual([6, 7]);
      expect(handedIn("budget: RequestBudget, target: Target")).toEqual([6, 7]);
      expect(handedIn("{ target }: Options")).toEqual([]);
    });

    for (const store of [
      "await safeDb(save);",
      "await saveAll(safeDb, rows);",
      "await saveAll({ safeDb, rows });",
      "await enqueueRun(id);",
    ]) {
      test(`${store} is late on its own and in time through the budget`, () => {
        expect(lateIn(store)).toEqual(LATE);
        const step = store.replace("await ", "").replace(";", "");
        expect(
          lateIn(`await budget.store(async () => await ${step});`),
        ).toEqual([]);
        expect(
          lateIn(`await budget.finish(async () => await ${step});`),
        ).toEqual([]);
      });
    }
  });

  test("a request budget, apart from the waits a handler states itself", () => {
    expect(
      readTree({
        "handlers/a/routes.ts": 'import a from "./a";\nroutes(a);',
        "handlers/a/a.ts":
          "const WORK_MS = 45_000;\nconst config = { requestTimeoutMs: WORK_MS + 5_000 };\nexport default handler(config, () => createRequestBudget({ workMs: WORK_MS, signal }));",
      }),
    ).toEqual([
      {
        id: "handlers/a/a.ts",
        budgetMs: 45_000,
        declaredMs: 50_000,
        waits: [],
      },
    ]);
  });
});
