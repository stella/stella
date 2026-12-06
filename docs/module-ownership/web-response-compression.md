# Content coding of the web server's responses

Generated from `scripts/ownership/web-response-compression.ts`. See [Module ownership](../module-ownership.md).

| Capability                                                                | Owner                                  | Enforcement | Summary                                                                                                                                                                                                                                                                             |
| ------------------------------------------------------------------------- | -------------------------------------- | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `web-response-compression` — Content coding of the web server's responses | `apps/web/src/response-compression.ts` | none        | Negotiates gzip or Brotli from `Accept-Encoding` and encodes compressible text responses with a flush after every chunk, so a streamed document's shell is not held back. `createServerFetch` applies it once, after the single flight, so a shared render keeps one identity copy. |
