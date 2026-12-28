# Signing out in the web app

Generated from `scripts/ownership/sign-out.ts`. See [Module ownership](../module-ownership.md).

| Capability                              | Owner                                        | Enforcement                          | Summary                                                                                                                                                                                                                                                          |
| --------------------------------------- | -------------------------------------------- | ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sign-out` — Signing out in the web app | `apps/web/src/lib/account/session-change.ts` | call `.signOut()` in `apps/web/src/` | A sign-out takes the page with it, so `signOutAndRelease` takes the `SettledWork` that only `settleBeforeSessionChange` makes, after every open editor has saved or was asked about. It also clears what the browser keeps of the user and tells the other tabs. |
