# Constructing BullMQ workers with a shared failure record and fetch backoff policy

Generated from `scripts/ownership/bullmq-worker.ts`. See [Module ownership](../module-ownership.md).

| Capability                                                                                          | Owner                              | Enforcement                   | Summary                                                                                                                                                                                            |
| --------------------------------------------------------------------------------------------------- | ---------------------------------- | ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bullmq-worker` — Constructing BullMQ workers with a shared failure record and fetch backoff policy | `apps/api/src/lib/bullmq-queue.ts` | import `Worker` from `bullmq` | BullMqWorker owns persisted job failure records while retaining original errors in worker events, and backs off its fetch loop after a Valkey error reply. All queue workers use this constructor. |
