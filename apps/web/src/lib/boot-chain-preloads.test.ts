import { describe, expect, test } from "bun:test";

import {
  bootChainPreloadHrefs,
  DOCUMENT_RENDERING,
} from "@/lib/boot-chain-preloads";

const table = {
  kind: "bundled",
  urls: {
    "client-runtime": ["/assets/client-runtime.js", "/assets/router.js"],
    "auth-queries": ["/assets/auth-queries.js", "/assets/router.js"],
    "auth-client": ["/assets/auth-client.js"],
    "client-document-locale": ["/assets/client-document-locale.js"],
  },
} as const;

describe("boot chain preload links", () => {
  test("a server-rendered document links only the client runtime", () => {
    expect(
      bootChainPreloadHrefs({ table, rendering: DOCUMENT_RENDERING.server }),
    ).toEqual(["/assets/client-runtime.js", "/assets/router.js"]);
  });

  test("a client-rendered document links the whole chain once, in chain order", () => {
    expect(
      bootChainPreloadHrefs({ table, rendering: DOCUMENT_RENDERING.client }),
    ).toEqual([
      "/assets/client-runtime.js",
      "/assets/router.js",
      "/assets/auth-queries.js",
      "/assets/auth-client.js",
      "/assets/client-document-locale.js",
    ]);
  });

  test("development links nothing", () => {
    expect(
      bootChainPreloadHrefs({
        table: { kind: "unbundled" },
        rendering: DOCUMENT_RENDERING.client,
      }),
    ).toEqual([]);
  });
});
