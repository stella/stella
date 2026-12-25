# Changing the active organization in the web app

Generated from `scripts/ownership/active-organization.ts`. See [Module ownership](../module-ownership.md).

| Capability                                                              | Owner                                        | Enforcement                                        | Summary                                                                                                                                                                                                               |
| ----------------------------------------------------------------------- | -------------------------------------------- | -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `active-organization` — Changing the active organization in the web app | `apps/web/src/lib/account/session-change.ts` | call `organization.setActive()` in `apps/web/src/` | Another organization replaces the page like a sign-out does, so `changeActiveOrganization` takes the `SettledWork` that only `settleBeforeSessionChange` makes, after every open editor has saved or was asked about. |
