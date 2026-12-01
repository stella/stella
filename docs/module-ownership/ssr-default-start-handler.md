# Handing a request to the default TanStack Start handler

Generated from `scripts/ownership/ssr-default-start-handler.ts`. See [Module ownership](../module-ownership.md).

| Capability                                                                            | Owner                    | Enforcement                                 | Summary                                                                                                                                                                                                                          |
| ------------------------------------------------------------------------------------- | ------------------------ | ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ssr-default-start-handler` — Handing a request to the default TanStack Start handler | `apps/web/src/server.ts` | import `@tanstack/react-start/server-entry` | The default start handler renders a page for any GET it receives, whatever the request accepts. Only the server entry may reach it, after the render admission has decided whether the request renders (see `ssr-render-entry`). |
