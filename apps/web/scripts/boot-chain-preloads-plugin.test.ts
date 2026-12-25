import { panic } from "better-result";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createLogger, createServer } from "vite";

import {
  bootChainChunks,
  bootChainPreloadsPlugin,
  domainCatalogsByLocale,
  lazyImportChunks,
} from "./boot-chain-preloads-plugin";

type ChunkShape = {
  imports?: string[];
  isEntry?: boolean;
  /** The module a lazy chunk serves to `import()`. */
  facadeOf?: string;
  /** Modules the chunk carries besides its facade. */
  carries?: string[];
};

const chunk = (
  fileName: string,
  { imports = [], isEntry = false, facadeOf, carries = [] }: ChunkShape = {},
) => ({
  fileName,
  imports,
  isEntry,
  isDynamicEntry: facadeOf !== undefined,
  facadeModuleId: isEntry ? "/app/src/client.tsx" : (facadeOf ?? null),
  moduleIds: facadeOf === undefined ? carries : [facadeOf, ...carries],
});

const moduleIds = {
  "client-runtime": "/app/src/client-runtime.tsx",
  "auth-queries": "/app/src/lib/auth-queries.ts",
  "auth-client": "/app/src/lib/auth-client.ts",
  "client-document-locale": "/app/src/i18n/client-document-locale.ts",
  "auth-frame-pickers": "/app/src/routes/-auth-frame-pickers.tsx",
  "knowledge-public-frame": "/app/src/routes/-knowledge-public-frame.tsx",
};

// The production shape: the entry and its vendor chunks load eagerly, each
// boot chain module has a lazy chunk, and lazy chunks share imports. When the
// bundler places a module's code in another chunk, `import()` loads a facade
// that re-exports it: from an eager chunk (auth-queries), or from a lazy one
// that carries the module's name too (client-document-locale).
const chunks = [
  chunk("assets/client.js", {
    imports: ["assets/vendor-react.js", "assets/vendor-tanstack.js"],
    isEntry: true,
  }),
  chunk("assets/vendor-react.js"),
  // The shell's own catalogue: imported statically too, so the bundler emits
  // no chunk of its own for its `import()`.
  chunk("assets/vendor-tanstack.js", {
    carries: ["/app/src/i18n/en/shell.json"],
  }),
  chunk("assets/client-runtime.js", {
    imports: ["assets/vendor-react.js", "assets/router.js"],
    facadeOf: moduleIds["client-runtime"],
  }),
  chunk("assets/router.js"),
  chunk("assets/auth-queries-facade.js", {
    imports: ["assets/vendor-tanstack.js"],
    facadeOf: moduleIds["auth-queries"],
  }),
  chunk("assets/auth-client.js", {
    imports: ["assets/vendor-auth.js"],
    facadeOf: moduleIds["auth-client"],
  }),
  chunk("assets/vendor-auth.js"),
  chunk("assets/client-document-locale-facade.js", {
    imports: ["assets/client-document-locale-code.js"],
    facadeOf: moduleIds["client-document-locale"],
  }),
  chunk("assets/client-document-locale-code.js", {
    imports: ["assets/router.js"],
  }),
  chunk("assets/auth-frame-pickers.js", {
    imports: ["assets/vendor-react.js"],
    facadeOf: moduleIds["auth-frame-pickers"],
  }),
  chunk("assets/knowledge-public-frame.js", {
    imports: ["assets/vendor-react.js"],
    facadeOf: moduleIds["knowledge-public-frame"],
  }),
  chunk("assets/auth-en.js", { facadeOf: "/app/src/i18n/en/auth.json" }),
  chunk("assets/core-en.js", {
    imports: ["assets/router.js"],
    facadeOf: "/app/src/i18n/en/core.json",
  }),
];

describe("boot chain chunks", () => {
  test("each module lists its chunk and static imports, less what the entry loads", () => {
    expect(bootChainChunks({ chunks, moduleIds })).toEqual({
      "client-runtime": ["assets/client-runtime.js", "assets/router.js"],
      "auth-queries": ["assets/auth-queries-facade.js"],
      "auth-client": ["assets/auth-client.js", "assets/vendor-auth.js"],
      "client-document-locale": [
        "assets/client-document-locale-code.js",
        "assets/client-document-locale-facade.js",
        "assets/router.js",
      ],
      "auth-frame-pickers": ["assets/auth-frame-pickers.js"],
      "knowledge-public-frame": ["assets/knowledge-public-frame.js"],
    });
  });

  test("several modules list their chunks together, once", () => {
    expect(
      lazyImportChunks(chunks)([
        "/app/src/i18n/en/auth.json",
        "/app/src/i18n/en/core.json",
        moduleIds["client-runtime"],
      ]),
    ).toEqual([
      "assets/auth-en.js",
      "assets/client-runtime.js",
      "assets/core-en.js",
      "assets/router.js",
    ]);
  });

  test("a module the entry already loads adds no chunk", () => {
    expect(
      lazyImportChunks(chunks)([
        "/app/src/i18n/en/shell.json",
        "/app/src/i18n/en/auth.json",
      ]),
    ).toEqual(["assets/auth-en.js"]);
  });

  test("a boot chain module no chunk serves to import() fails the build", () => {
    expect(() =>
      bootChainChunks({
        chunks: chunks.filter(
          ({ fileName }) => fileName !== "assets/auth-client.js",
        ),
        moduleIds,
      }),
    ).toThrow("/app/src/lib/auth-client.ts");
  });

  test("an import of a chunk the build did not emit fails the build", () => {
    expect(() =>
      bootChainChunks({
        chunks: chunks.filter(
          ({ fileName }) => fileName !== "assets/vendor-auth.js",
        ),
        moduleIds,
      }),
    ).toThrow("assets/vendor-auth.js");
  });
});

describe("message catalogs", () => {
  const catalog = (locale: string, domain: string) =>
    `/repo/apps/web/src/i18n/namespaces/${locale}/${domain}.json`;

  test("group by locale as the loaders import them", () => {
    expect(
      domainCatalogsByLocale([
        catalog("en", "auth"),
        catalog("pt-BR", "auth"),
        catalog("en", "chat"),
        catalog("pt-BR", "chat"),
      ]),
    ).toEqual(
      new Map([
        ["en", [catalog("en", "auth"), catalog("en", "chat")]],
        ["pt-BR", [catalog("pt-BR", "auth"), catalog("pt-BR", "chat")]],
      ]),
    );
  });

  test("a locale without every domain fails the build", () => {
    expect(() =>
      domainCatalogsByLocale([
        catalog("en", "auth"),
        catalog("en", "chat"),
        catalog("cs", "auth"),
      ]),
    ).toThrow("different domains per locale");
    expect(() => domainCatalogsByLocale([])).toThrow(
      "different domains per locale",
    );
  });

  test("an import that is no catalog fails the build", () => {
    expect(() =>
      domainCatalogsByLocale(["/repo/apps/web/src/i18n/other.ts"]),
    ).toThrow("which is no catalog");
  });
});

describe("dev dependency scan", () => {
  const root = mkdtempSync(path.join(tmpdir(), "boot-chain-scan-"));
  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  // The scan reads client sources as written, before Start strips their
  // server-only code; a scan that fails skips pre-bundling, and the dev
  // server then reloads the page whenever it meets a dependency late.
  test("a client source importing the server table does not fail the scan", async () => {
    writeFileSync(
      path.join(root, "index.html"),
      '<script type="module" src="/main.ts"></script>',
    );
    writeFileSync(
      path.join(root, "main.ts"),
      'export { bootChainPreloads } from "virtual:stella-boot-chain-preloads";',
    );
    const logger = createLogger("silent");
    const errors: string[] = [];
    const server = await createServer({
      root,
      configFile: false,
      cacheDir: path.join(root, ".vite"),
      customLogger: {
        ...logger,
        error: (message) => {
          errors.push(message);
        },
      },
      server: { middlewareMode: true, ws: false },
      plugins: [bootChainPreloadsPlugin()],
    });
    const client = server.environments.client;
    // The optimizer starts the scan once the environment listens.
    await client.listen(server);
    await (client.depsOptimizer ?? panic("The dev server optimizes no deps"))
      .scanProcessing;
    await server.close();

    expect(errors).toEqual([]);
  });
});
