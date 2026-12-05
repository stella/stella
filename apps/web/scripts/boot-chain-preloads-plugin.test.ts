import { describe, expect, test } from "bun:test";

import {
  bootChainChunks,
  lazyImportChunks,
} from "./boot-chain-preloads-plugin";

type ChunkShape = {
  imports?: string[];
  isEntry?: boolean;
  /** The module a lazy chunk serves to `import()`. */
  facadeOf?: string;
};

const chunk = (
  fileName: string,
  { imports = [], isEntry = false, facadeOf }: ChunkShape = {},
) => ({
  fileName,
  imports,
  isEntry,
  isDynamicEntry: facadeOf !== undefined,
  facadeModuleId: isEntry ? "/app/src/client.tsx" : (facadeOf ?? null),
});

const moduleIds = {
  "client-runtime": "/app/src/client-runtime.tsx",
  "auth-queries": "/app/src/lib/auth-queries.ts",
  "auth-client": "/app/src/lib/auth-client.ts",
  "client-document-locale": "/app/src/i18n/client-document-locale.ts",
  "auth-frame-pickers": "/app/src/routes/-auth-frame-pickers.tsx",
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
  chunk("assets/vendor-tanstack.js"),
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
