# Opening Darkline WebAssembly documents

Generated from `scripts/ownership/darkline.ts`. See [Module ownership](../module-ownership.md).

| Capability                                          | Owner                                                                                                                                                   | Enforcement               | Summary                                                                                                                    |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `darkline` — Opening Darkline WebAssembly documents | `apps/api/src/lib/files/darkline-document.ts`, `apps/mobile/src/components/document-viewer/pdf-pages.tsx`, `apps/web/src/workers/pdf-preview-worker.ts` | import `@stll/pdf-engine` | The workers and mobile viewer initialize the engine once per runtime and release each document when its consumer finishes. |
