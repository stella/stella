import { describe, expect, test } from "bun:test";

import {
  bootChainPreloadHrefs,
  DOCUMENT_RENDERING,
  documentPreloadHrefs,
} from "@/boot/chain-preloads";
import { APP_FRAME_SCOPE } from "@/routes/-app-frame-scope";

const table = {
  kind: "bundled",
  urls: {
    "client-runtime": ["/assets/client-runtime.js", "/assets/router.js"],
    "auth-queries": ["/assets/auth-queries.js", "/assets/router.js"],
    "auth-client": ["/assets/auth-client.js"],
    "client-document-locale": ["/assets/client-document-locale.js"],
    "auth-frame-pickers": ["/assets/auth-frame-pickers.js"],
    "knowledge-public-frame": ["/assets/knowledge-public-frame.js"],
  },
  catalogs: {
    en: ["/assets/auth.js", "/assets/core.js"],
    cs: ["/assets/auth-cs.js", "/assets/core-cs.js"],
  },
} as const;

const CLIENT_CHAIN = [
  "/assets/client-runtime.js",
  "/assets/router.js",
  "/assets/auth-queries.js",
  "/assets/auth-client.js",
  "/assets/client-document-locale.js",
];

describe("boot chain preload links", () => {
  test("a server-rendered document links only the client runtime", () => {
    expect(
      bootChainPreloadHrefs({
        table,
        document: {
          rendering: DOCUMENT_RENDERING.server,
          frame: APP_FRAME_SCOPE.none,
          locale: "en",
        },
      }),
    ).toEqual(["/assets/client-runtime.js", "/assets/router.js"]);
  });

  test("a client-rendered document links the chain once, in chain order, then its locale's catalogs", () => {
    expect(
      bootChainPreloadHrefs({
        table,
        document: {
          rendering: DOCUMENT_RENDERING.client,
          frame: APP_FRAME_SCOPE.member,
          locale: "cs",
        },
      }),
    ).toEqual([...CLIENT_CHAIN, "/assets/auth-cs.js", "/assets/core-cs.js"]);
  });

  test("the sign-in frame adds its pickers", () => {
    expect(
      bootChainPreloadHrefs({
        table,
        document: {
          rendering: DOCUMENT_RENDERING.client,
          frame: APP_FRAME_SCOPE.auth,
          locale: "en",
        },
      }),
    ).toEqual([
      ...CLIENT_CHAIN,
      "/assets/auth-frame-pickers.js",
      "/assets/auth.js",
      "/assets/core.js",
    ]);
  });

  test("a published page adds the shell the server renders it in", () => {
    expect(
      bootChainPreloadHrefs({
        table,
        document: {
          rendering: DOCUMENT_RENDERING.server,
          frame: APP_FRAME_SCOPE.published,
          locale: "en",
        },
      }),
    ).toEqual([
      "/assets/client-runtime.js",
      "/assets/router.js",
      "/assets/knowledge-public-frame.js",
    ]);
  });

  test("a locale the build recorded no catalogs for is a bug", () => {
    expect(() =>
      bootChainPreloadHrefs({
        table,
        document: {
          rendering: DOCUMENT_RENDERING.client,
          frame: APP_FRAME_SCOPE.member,
          locale: "de",
        },
      }),
    ).toThrow("de");
  });

  test("development links nothing", () => {
    expect(
      bootChainPreloadHrefs({
        table: { kind: "unbundled" },
        document: {
          rendering: DOCUMENT_RENDERING.client,
          frame: APP_FRAME_SCOPE.auth,
          locale: "en",
        },
      }),
    ).toEqual([]);
  });

  test("a client-rendered document adds its matched routes' chunks, and each link Start already writes is left out", () => {
    const manifestRoutes = {
      __root__: { preloads: ["/assets/entry.js", "/assets/router.js"] },
      "/auth": { preloads: ["/assets/auth-route.js"] },
      "/auth/": {
        preloads: [{ href: "/assets/sign-in.js" }, "/assets/router.js"],
      },
    };
    expect(
      documentPreloadHrefs({
        table,
        document: {
          rendering: DOCUMENT_RENDERING.client,
          frame: APP_FRAME_SCOPE.member,
          locale: "en",
        },
        routeIds: ["__root__", "/auth", "/auth/"],
        manifestRoutes,
        linkedByStart: new Set(["/assets/entry.js", "/assets/router.js"]),
      }),
    ).toEqual([
      "/assets/client-runtime.js",
      "/assets/auth-queries.js",
      "/assets/auth-client.js",
      "/assets/client-document-locale.js",
      "/assets/auth.js",
      "/assets/core.js",
      "/assets/auth-route.js",
      "/assets/sign-in.js",
    ]);
  });

  test("a server-rendered document leaves its routes to Start", () => {
    expect(
      documentPreloadHrefs({
        table,
        document: {
          rendering: DOCUMENT_RENDERING.server,
          frame: APP_FRAME_SCOPE.none,
          locale: "en",
        },
        routeIds: ["__root__", "/law"],
        manifestRoutes: { "/law": { preloads: ["/assets/law.js"] } },
        linkedByStart: new Set(),
      }),
    ).toEqual(["/assets/client-runtime.js", "/assets/router.js"]);
  });
});
