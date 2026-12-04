import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "ssr-render-entry",
  capability: "Starting a server render of a web page",
  owner: ["apps/web/src/server.ts"],
  summary:
    "A server render holds memory from its first loader read until its last " +
    "byte is sent, so the number running at once is the web server's memory " +
    "bound. The server entry sends every render through the render admission " +
    "(`apps/web/src/ssr-admission.ts`), which caps renders in flight, queues " +
    "a few briefly and answers the rest 503 with Retry-After. A start handler, " +
    "renderer or bounded response built anywhere else would render outside " +
    "that bound, so these entry points stay in the server entry.",
  enforcement: {
    kind: "import",
    specifiers: [
      "@tanstack/react-start/server",
      // The same handler from the packages that package re-exports.
      "@tanstack/react-start-server",
      "@tanstack/start-server-core",
      "apps/web/src/ssr-renderer.ts",
      "apps/web/src/ssr-response-stream.ts",
    ],
    names: [
      "createStartHandler",
      "renderSsrResponse",
      "fetchBoundedSsrResponse",
    ],
    allowed: [],
  },
} as const satisfies OwnershipEntry;
