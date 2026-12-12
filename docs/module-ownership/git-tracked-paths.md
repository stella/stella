# Listing Git index and working tree paths

Generated from `scripts/ownership/git-tracked-paths.ts`. See [Module ownership](../module-ownership.md).

| Capability                                                     | Owner                                       | Enforcement                                                                                   | Summary                                                                                                                |
| -------------------------------------------------------------- | ------------------------------------------- | --------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `git-tracked-paths` — Listing Git index and working tree paths | `packages/scripts/src/git-tracked-paths.ts` | literal pattern `^ls-files$\|(?:^\|[\s;&\|(/])git\s+(?:[^\n]*?\s)?ls-files\b\|^\s+ls-files\b` | Workspace inventories share NUL-delimited Git reads and reject unresolved index stages before consuming tracked paths. |
