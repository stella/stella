import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "aggregate-lock",
  capability: "Acquiring transaction aggregate locks",
  owner: [
    "apps/api/src/lib/db/aggregate-lock.ts",
    "apps/api/src/lib/db/aggregate-lock/corpus-projection.ts",
    "apps/api/src/lib/db/aggregate-lock/invoice-transition-source.ts",
    "apps/api/src/lib/db/aggregate-lock/pending-row-locks.ts",
    "apps/api/src/lib/db/aggregate-lock-entries/",
    "apps/api/src/lib/db/aggregate-chain-entries/",
    "apps/api/src/lib/db/fenced-transaction.ts",
    "apps/api/src/lib/db/transaction-abort.ts",
  ],
  summary:
    "One registry orders blocking aggregate acquisitions across the physical transaction. " +
    "Explicit row modes govern held coverage; blocking upgrades require the strongest mode first. " +
    "TRY and NOWAIT requests return typed busy results. " +
    "Registered chains enforce rank order. Selected-row acquisitions compose the registered identity and tenant " +
    "predicate before locking; caller predicates can only narrow it and caller locking clauses are rejected. " +
    "Joined source queries declare ranked entity, version, and field targets with explicit OF coverage. " +
    "Bounded entity snapshots acquire a sorted, scoped batch in one query. " +
    "Returned physical identity and tenant scope are checked against registered projected columns. " +
    "Successful locking-query execution reserves the declared ordering identity, even when no rows return; " +
    "only returned identities confirm held coverage for later same-key acquisitions. " +
    "The owner closes transaction histories, links savepoint levels, merges reservations and held locks on release, " +
    "and discards them on rollback. The confinement rule and exact-site inventory " +
    "reject raw acquisitions and transaction boundaries outside the owner; " +
    "existing sites remain in a reasoned shrinking baseline. Nonblocking skip-locked batches " +
    "own a fresh bounded transaction and prohibit later aggregate acquisitions. A transaction runner " +
    "that locks before its callers' work is built as a fence, so work can take earlier-ranked locks ahead of it. Mutation route " +
    "enumeration requires a declaration or a legacy entry.",
  enforcement: { kind: "none" },
} as const satisfies OwnershipEntry;
