import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import type { Block, DocumentAst } from "@stll/legal-ast/document-ast";
import { windowDocumentText } from "@stll/legal-ast/document-window";
import { SERVER_RENDER_DOCUMENT_WINDOW } from "@stll/legal-ast/document-window-budget";
import type { Inline } from "@stll/legal-ast/inline";
import { assertProperty, propertySeed } from "@stll/property-testing";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({
  settings: {
    enableJavaScriptEvaluation: true,
    // Only trusted, locally generated router hydration scripts execute here.
    suppressInsecureJavaScriptEnvironmentWarning: true,
  },
});

const { QueryClientProvider, useQuery } = await import("@tanstack/react-query");
const {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} = await import("@tanstack/react-router");
const { setupRouterSsrQueryIntegration } =
  await import("@tanstack/react-router-ssr-query");
const { attachRouterServerSsrUtils, bindSsrResponseToRequest } =
  await import("@tanstack/react-router/ssr/server");
const { hydrate } = await import("@tanstack/react-router/ssr/client");
const { renderSsrResponse } = await import("./ssr-renderer");
const { createAppQueryClient, ensureRouteQueryData } =
  await import("@/lib/react-query");
const { createRequestDehydrationPredicate } = await import("./ssr-dehydration");
const {
  ANONYMOUS_SSR_DEHYDRATED_BYTES_MAX,
  boundedJsonBytes,
  nestsWithin,
  SSR_DEHYDRATED_DEPTH_MAX,
} = await import("./ssr-dehydration-budget");

afterAll(async () => {
  await unregisterDomEnvironment();
});

afterEach(() => {
  for (const script of document.querySelectorAll("script")) {
    script.remove();
  }
});

const PATH = "/law/cze/statutes/synthetic-act";
const ACT_KEY = ["statutes", "act"];
const SHELF_KEY = ["statutes", "shelf"];
const SHELF_TITLE = "Synthetic shelf";

/**
 * A long act, generated: numbered sections with multi-byte wording, as long
 * as `bytes` asks. Every block's text is unique, so a block that reaches the
 * page can be found in it.
 */
const syntheticAct = (bytes: number): DocumentAst => {
  const blocks: Block[] = [];
  let size = 0;
  for (let index = 0; size < bytes; index += 1) {
    const text =
      `§ ${index} Ustanovení číslo ${index} upravuje příliš dlouhý zákon. `.repeat(
        8,
      );
    blocks.push(
      index % 10 === 0
        ? {
            id: `h${index}`,
            anchorId: `par_${index}`,
            type: "heading",
            level: 2,
            inlines: [{ type: "text", text: `§ ${index}` }],
            plainText: `§ ${index}`,
          }
        : {
            id: `p${index}`,
            anchorId: `par_${index}-odst_1`,
            type: "paragraph",
            inlines: [{ type: "text", text }],
            plainText: text,
          },
    );
    size += text.length;
  }
  return {
    version: 1,
    source: {
      system: "synthetic",
      documentId: "act",
      webUrl: "",
      printUrl: "",
    },
    metadata: {
      caseNumber: null,
      ecli: null,
      court: null,
      decisionDate: null,
      decisionType: null,
      keywords: [],
      statutes: [],
    },
    blocks,
  };
};

const LAST_SECTION = (act: DocumentAst) => act.blocks.at(-1)?.plainText ?? "";

type AppQueryClient = ReturnType<typeof createAppQueryClient>;
let inBrowser = false;
// The act the current render's reads answer with.
let servedAct: DocumentAst | null = null;
const readAct = () => servedAct ?? panic("No act is being served");

const Page = () => {
  const shelf = useQuery({
    queryKey: SHELF_KEY,
    queryFn: () => [SHELF_TITLE],
  });
  const document = useQuery({
    queryKey: ACT_KEY,
    // The browser reads the act again when the page did not carry it.
    queryFn: () => (inBrowser ? readAct() : null),
  });
  return (
    <main>
      <h1>{shelf.data?.join(", ")}</h1>
      <p>{document.data === undefined ? "" : LAST_SECTION(readAct())}</p>
    </main>
  );
};

const createTree = (queryClient: AppQueryClient) => {
  const root = createRootRoute({
    component: () => (
      <html lang="en">
        <head />
        <body>
          <QueryClientProvider client={queryClient}>
            <Outlet />
          </QueryClientProvider>
        </body>
      </html>
    ),
  });
  const page = createRoute({
    getParentRoute: () => root,
    path: PATH,
    loader: async () => {
      await ensureRouteQueryData(queryClient, {
        queryKey: SHELF_KEY,
        queryFn: () => [SHELF_TITLE],
      });
      await ensureRouteQueryData(queryClient, {
        queryKey: ACT_KEY,
        queryFn: readAct,
      });
      return null;
    },
    component: Page,
  });
  return root.addChildren([page]);
};

const createAppRouter = ({
  act,
  anonymous,
  isServer,
  lines,
}: {
  act: DocumentAst;
  anonymous: boolean;
  isServer: boolean;
  lines: string[];
}) => {
  servedAct = act;
  const queryClient = createAppQueryClient();
  const router = createRouter({
    routeTree: createTree(queryClient),
    history: createMemoryHistory({ initialEntries: [PATH] }),
    isServer,
  });
  setupRouterSsrQueryIntegration({
    router,
    queryClient,
    wrapQueryClient: false,
    dehydrateOptions: {
      shouldDehydrateQuery: createRequestDehydrationPredicate(
        { anonymous, pathname: PATH },
        {
          writeDiagnostic: (line) => {
            lines.push(line);
          },
        },
      ),
    },
  });
  return { queryClient, router };
};

/** One server render of the page through the app's renderer. */
const renderOnServer = async (act: DocumentAst, anonymous: boolean) => {
  inBrowser = false;
  const lines: string[] = [];
  const server = createAppRouter({ act, anonymous, isServer: true, lines });
  attachRouterServerSsrUtils({ router: server.router, manifest: undefined });
  await server.router.load();
  await server.router.serverSsr?.dehydrate({
    signal: new AbortController().signal,
  });
  const request = new Request(`https://stella.test${PATH}`);
  const rendered = await renderSsrResponse({
    request,
    rendererSignal: new AbortController().signal,
    router: server.router,
    responseHeaders: new Headers({ "Content-Type": "text/html" }),
    children: <RouterProvider router={server.router} />,
    reportError: (error) => {
      throw error;
    },
  });
  if (rendered.isErr()) {
    throw rendered.error;
  }
  const html = await bindSsrResponseToRequest(
    server.router,
    rendered.value,
    request.signal,
  ).response.text();
  const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gu)].map(
    ([, source = ""]) => source,
  );
  return { html, lines, scripts };
};

/** The page's serialized state: what its scripts carry, the markup aside. */
const stateBytes = (scripts: readonly string[]) =>
  new TextEncoder().encode(scripts.join("")).byteLength;

/** Hydrate a browser router from a server render's scripts. */
const hydrateInBrowser = async (
  act: DocumentAst,
  anonymous: boolean,
  scripts: readonly string[],
) => {
  for (const source of scripts) {
    const script = document.createElement("script");
    script.textContent = source;
    document.body.append(script);
  }
  inBrowser = true;
  const client = createAppRouter({
    act,
    anonymous,
    isServer: false,
    lines: [],
  });
  await hydrate(client.router);
  return client;
};

// Its JSON is about twice its text: well over the cap, and no more.
const longAct = syntheticAct(ANONYMOUS_SSR_DEHYDRATED_BYTES_MAX);

describe("an anonymous server render", () => {
  test("leaves a read over the cap out of the page, says so once, and keeps the rest", async () => {
    const { lines, scripts } = await renderOnServer(longAct, true);
    // The act is not in the page's state; the shelf is.
    expect(scripts.join("")).not.toContain(LAST_SECTION(longAct));
    expect(scripts.join("")).toContain(SHELF_TITLE);
    expect(stateBytes(scripts)).toBeLessThan(
      ANONYMOUS_SSR_DEHYDRATED_BYTES_MAX,
    );
    expect(lines.map((line): unknown => JSON.parse(line))).toEqual([
      {
        severity: "INFO",
        message: "ssr.dehydration_capped",
        route: "/law/cze/statutes",
        maxBytes: ANONYMOUS_SSR_DEHYDRATED_BYTES_MAX,
      },
    ]);

    const client = await hydrateInBrowser(longAct, true, scripts);
    // The browser has the shelf from the page and reads the act itself.
    expect(client.queryClient.getQueryData(SHELF_KEY)).toEqual([SHELF_TITLE]);
    expect(client.queryClient.getQueryState(ACT_KEY)).toBeUndefined();
  });

  test("ships a windowed act whole, without a line", async () => {
    const head =
      windowDocumentText(
        { documentAst: longAct, fulltext: null },
        SERVER_RENDER_DOCUMENT_WINDOW,
      ).documentAst ?? panic("Expected a windowed act");
    const { lines, scripts } = await renderOnServer(head, true);
    expect(lines).toEqual([]);
    expect(scripts.join("")).toContain(LAST_SECTION(head));
    const client = await hydrateInBrowser(head, true, scripts);
    expect(client.queryClient.getQueryData(ACT_KEY)).toEqual(head);
  });
});

test("a member's render is left to the bounds of its own reads", async () => {
  const { lines, scripts } = await renderOnServer(longAct, false);
  expect(lines).toEqual([]);
  expect(scripts.join("")).toContain(LAST_SECTION(longAct));
  expect(stateBytes(scripts)).toBeGreaterThan(
    ANONYMOUS_SSR_DEHYDRATED_BYTES_MAX,
  );
});

/** An act whose one paragraph nests `levels` emphasis marks. */
const nestedAct = (levels: number): DocumentAst => {
  const plainText = "Nested wording";
  let inline: Inline = { type: "text", text: plainText };
  for (let level = 0; level < levels; level += 1) {
    inline = { type: "bold", children: [inline] };
  }
  return {
    ...syntheticAct(0),
    blocks: [
      {
        id: "p0",
        anchorId: "p0",
        type: "paragraph",
        inlines: [inline],
        plainText,
      },
    ],
  };
};

// A block's first inline sits four levels into an act and its text one more;
// each mark adds two.
const DEEPEST_MARKS = Math.floor((SSR_DEHYDRATED_DEPTH_MAX - 5) / 2);

describe.each([
  { name: "an anonymous render", anonymous: true },
  { name: "a member's render", anonymous: false },
])("nesting in $name", ({ anonymous }) => {
  test("ships an act nested to the bound", async () => {
    const act = nestedAct(DEEPEST_MARKS);
    const { lines, scripts } = await renderOnServer(act, anonymous);
    expect(lines).toEqual([]);
    const client = await hydrateInBrowser(act, anonymous, scripts);
    expect(client.queryClient.getQueryData(ACT_KEY)).toEqual(act);
  });

  test.each([DEEPEST_MARKS + 1, 200])(
    "leaves an act nested %d marks deep to the browser and keeps the rest",
    async (levels) => {
      const act = nestedAct(levels);
      const { lines, scripts } = await renderOnServer(act, anonymous);
      expect(lines.map((line): unknown => JSON.parse(line))).toEqual([
        {
          severity: "INFO",
          message: "ssr.dehydration_too_deep",
          route: "/law/cze/statutes",
          maxDepth: SSR_DEHYDRATED_DEPTH_MAX,
        },
      ]);
      const client = await hydrateInBrowser(act, anonymous, scripts);
      expect(client.queryClient.getQueryData(SHELF_KEY)).toEqual([SHELF_TITLE]);
      expect(client.queryClient.getQueryState(ACT_KEY)).toBeUndefined();
    },
  );
});

describe("nestsWithin", () => {
  test("measures a shared object from its deepest place", () => {
    const shared = { leaf: 1 };
    const value = { near: shared, far: { further: shared } };
    expect(nestsWithin(value, 3)).toBe(true);
    expect(nestsWithin(value, 2)).toBe(false);
  });

  test.each([
    { name: "a map's value", value: new Map([["key", { leaf: 1 }]]) },
    { name: "a map's key", value: new Map([[{ leaf: 1 }, "value"]]) },
    { name: "a set", value: new Set([{ leaf: 1 }]) },
  ])("looks inside $name", ({ value }) => {
    expect(nestsWithin(value, 2)).toBe(true);
    expect(nestsWithin(value, 1)).toBe(false);
  });

  test("ends on a cycle", () => {
    const value: { self?: unknown } = {};
    value.self = value;
    expect(nestsWithin(value, 10)).toBe(false);
  });
});

describe("boundedJsonBytes", () => {
  // Strings without characters JSON escapes, so the exact size is known.
  const plainJson = fc.letrec((tie) => ({
    value: fc.oneof(
      { depthSize: "small" },
      fc.string({ unit: fc.constantFrom("a", "č", "€", "😀", " ") }),
      fc.integer(),
      fc.boolean(),
      fc.constant(null),
      fc.array(tie("value"), { size: "xsmall" }),
      fc.dictionary(
        fc.string({ unit: fc.constantFrom("k", "ř"), size: "xsmall" }),
        tie("value"),
        { size: "xsmall" },
      ),
    ),
  })).value;

  test("never counts less than the JSON a value serializes to", async () => {
    await assertProperty(
      "never counts less than the JSON a value serializes to",
      fc.property(plainJson, (value) => {
        const exact = new TextEncoder().encode(
          JSON.stringify(value),
        ).byteLength;
        const counted = boundedJsonBytes(value, Number.MAX_SAFE_INTEGER);
        expect(counted).not.toBeNull();
        expect(counted ?? 0).toBeGreaterThanOrEqual(exact);
      }),
      { numRuns: 300, seed: propertySeed() },
    );
  });

  test("answers null exactly when the count passes the limit", async () => {
    await assertProperty(
      "answers null exactly when the count passes the limit",
      fc.property(plainJson, fc.nat(400), (value, limit) => {
        const total = boundedJsonBytes(value, Number.MAX_SAFE_INTEGER) ?? 0;
        expect(boundedJsonBytes(value, limit)).toBe(
          total <= limit ? total : null,
        );
      }),
      { numRuns: 300, seed: propertySeed() },
    );
  });

  test("counts an object it has counted once only once", () => {
    const shared = { text: "x".repeat(100) };
    const counted = new WeakSet<object>();
    const first = boundedJsonBytes({ a: shared }, 1000, counted) ?? 0;
    const second = boundedJsonBytes({ b: shared }, 1000, counted) ?? 0;
    expect(second).toBeLessThan(first);
    // A value over the limit leaves nothing counted for later.
    const fresh = new WeakSet<object>();
    const big = { text: "y".repeat(200) };
    expect(boundedJsonBytes({ big }, 100, fresh)).toBeNull();
    expect(boundedJsonBytes({ big }, 1000, fresh)).toBeGreaterThan(200);
  });
});
