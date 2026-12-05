import { describe, expect, test } from "bun:test";

import { bootChainChunks } from "./boot-chain-preloads-plugin";

const chunk = (
  fileName: string,
  moduleIds: readonly string[],
  { imports = [], isEntry = false }: { imports?: string[]; isEntry?: boolean },
) => ({ fileName, moduleIds, imports, isEntry });

const moduleIds = {
  "client-runtime": "/app/src/client-runtime.tsx",
  "auth-queries": "/app/src/lib/auth-queries.ts",
  "auth-client": "/app/src/lib/auth-client.ts",
  "client-document-locale": "/app/src/i18n/client-document-locale.ts",
};

// The production shape: the entry and its vendor chunk load eagerly, each
// boot chain module has a lazy chunk, and lazy chunks share imports.
const chunks = [
  chunk("assets/client.js", ["/app/src/client.tsx"], {
    imports: ["assets/vendor-react.js"],
    isEntry: true,
  }),
  chunk("assets/vendor-react.js", ["/app/react.js"], {}),
  chunk("assets/client-runtime.js", ["/app/src/client-runtime.tsx"], {
    imports: ["assets/vendor-react.js", "assets/router.js"],
  }),
  chunk("assets/router.js", ["/app/router.js"], {}),
  chunk(
    "assets/auth-queries.js",
    ["/app/src/lib/auth-queries.ts", "/app/src/lib/consts.ts"],
    { imports: ["assets/router.js"] },
  ),
  chunk("assets/auth-client.js", ["/app/src/lib/auth-client.ts"], {
    imports: ["assets/vendor-auth.js"],
  }),
  chunk("assets/vendor-auth.js", ["/app/better-auth.js"], {}),
  chunk(
    "assets/client-document-locale.js",
    ["/app/src/i18n/client-document-locale.ts"],
    {},
  ),
];

describe("boot chain chunks", () => {
  test("each module lists its chunk and static imports, less what the entry loads", () => {
    expect(bootChainChunks({ chunks, moduleIds })).toEqual({
      "client-runtime": ["assets/client-runtime.js", "assets/router.js"],
      "auth-queries": ["assets/auth-queries.js", "assets/router.js"],
      "auth-client": ["assets/auth-client.js", "assets/vendor-auth.js"],
      "client-document-locale": ["assets/client-document-locale.js"],
    });
  });

  test("a boot chain module the build left out of every chunk fails the build", () => {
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
