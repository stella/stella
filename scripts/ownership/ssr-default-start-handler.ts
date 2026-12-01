import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "ssr-default-start-handler",
  capability: "Handing a request to the default TanStack Start handler",
  owner: ["apps/web/src/server.ts"],
  summary:
    "The default start handler renders a page for any GET it receives, " +
    "whatever the request accepts. Only the server entry may reach it, after " +
    "the render admission has decided whether the request renders (see " +
    "`ssr-render-entry`).",
  enforcement: {
    kind: "import",
    specifiers: ["@tanstack/react-start/server-entry"],
    allowed: [],
  },
} as const satisfies OwnershipEntry;
