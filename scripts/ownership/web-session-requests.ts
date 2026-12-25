import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "web-session-requests",
  capability: "Sending a browser request with the session cookie",
  owner: ["apps/web/src/lib/account/session-fetch.ts"],
  summary:
    "`sessionFetch` sends the cookie and sends a request once more when the server refused it because its session was replaced on the way; `sessionChangeFetch` is for a request that may replace the session, `pageMoveFetch` for one that opens another organization or signs out, and `sessionDownloadFetch` for a file the server prepares. Each names the member the page shows. Reach for `api` or `authClient` first, which use them.",
  enforcement: {
    kind: "literal-pattern",
    // The value of fetch's `credentials` option.
    pattern: "^include$",
    within: ["apps/web/src/"],
    allowed: [
      {
        path: "apps/web/src/components/billing/invoice-composer.pending.tsx",
        reason: "Names a table column, not a request option.",
      },
      {
        path: "apps/web/src/components/inspector/download-rendition-menu.tsx",
        reason: "Names a file name setting, not a request option.",
      },
      {
        path: "apps/web/src/components/inspector/file-download-service.logic.ts",
        reason: "Names a file name setting, not a request option.",
      },
    ],
  },
} as const satisfies OwnershipEntry;
