import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "ssr-stream-renderer",
  capability: "Rendering a page to a streamed HTML document",
  owner: ["apps/web/src/ssr-renderer.ts"],
  summary:
    "React's streaming renderers turn a page into the document the server " +
    "sends. The web server's renderer owns that call and is reached only from " +
    "the server entry, behind the render admission (see `ssr-render-entry`); " +
    "a second caller would render outside that bound.",
  enforcement: {
    kind: "import",
    specifiers: [
      "react-dom/server",
      "react-dom/server.browser",
      "react-dom/server.bun",
      "react-dom/server.edge",
      "react-dom/server.node",
    ],
    names: ["renderToReadableStream", "renderToPipeableStream"],
    allowed: [
      {
        path: "apps/web/src/i18n/request-i18n-stream.fixture.ts",
        reason:
          "A test fixture that streams a fixed tree to check request locales; it is never served.",
      },
    ],
  },
} as const satisfies OwnershipEntry;
