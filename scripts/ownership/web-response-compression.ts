import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "web-response-compression",
  capability: "Content coding of the web server's responses",
  owner: ["apps/web/src/response-compression.ts"],
  summary:
    "Negotiates gzip or Brotli from `Accept-Encoding` and encodes " +
    "compressible text responses with a flush after every chunk, so a " +
    "streamed document's shell is not held back. `createServerFetch` " +
    "applies it once, after the single flight, so a shared render keeps " +
    "one identity copy.",
  enforcement: { kind: "none" },
} as const satisfies OwnershipEntry;
