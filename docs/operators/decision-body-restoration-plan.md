# Prepare a document restoration plan

This command prepares a finite private report for an explicit list of decisions.
It has no apply mode, production writes, publisher client or maintenance lease.
Every database transaction comes through `openCaseLawNonCoordinatingReadOnlySession`: READ ONLY is set first on raw pools, without a schema or maintenance advisory lane. It is for short diagnostics, not writes or migration-consistent snapshots.

```sh
bun run apps/api/src/scripts/plan-decision-body-restoration.ts \
  --manifest /private/manifest.json --out-dir /private/new-plan-directory
```

Use the normal API runtime environment and a read-only database role. The output
directory must not exist; it is created with mode0700, and receipt files use
mode0600 and exclusive creation. Input manifests and output destinations are checked by resolved real paths and repository ancestry (including worktree Git files, bare repositories and parent symlinks); paths inside a repository are refused before any artifact or database reader is created. Keep all inputs and outputs private. A failure
leaves partial receipts without a completed summary; it does not authorize an
apply. Use a new directory when repeating a plan.

The JSON input is an array of at most1000 unique entries (at most4MiB). Each entry
has `decisionId`, REQUIRED `expectedContentHash` and `publisher` fields freezing
`sourceId`, `sourceDocumentId`, `sourceRawS3Key`, `documentUrl`, `courtId`,
`caseNumber`, and `language`. Missing values are refused; current values are
never substituted for census evidence. `classification` includes the original `recordCourtId`/`recordDocket` (checked against the current row) and `type: "clear-conflict"`,
`attachedCourtId`, `evidenceSha256` (the independent classification receipt's
digest), and `openingSha256` (SHA256 of the UTF-8 first190 Unicode code points
of the text classified). The latter must match the current authoritative text.
Other classifications and unknown fields are rejected. Current refill cost
policy is restricted to `sk-courts`; other sources receive a typed refusal.

Never run this plan during a deployment or migration. The operator runner must refuse while a deployment is in progress. Reads use independent short transactions, so this is not a migration-consistent snapshot. Every receipt and summary records `readConsistency.type: "not-migration-consistent"`, the database identity and ordered applied-migration ledger digest/count/name observed at start and end. An empty or unreadable ledger refuses the run; differing observations refuse every collected proposal as `schema-drift`. Matching observations do not prove that no migration was in progress between them. No proposal file is emitted until the ending observation is known.

For each exact id the plan checks the content hash and frozen identity, discovers
composed holders through the same selector erasure uses, reads derived-row counts
and receipt state, and captures text digest plus first300 characters. Off-row text
uses the existing packed/plain routing and tombstone reader. Compressed text may
require reading/decompressing the entire object. No object listing is used.
Companions are selected by source/language/docket and the independently identified
court. Missing or ambiguous companions stop the proposal. A separate readable
row is still subject to independent review of its captured body opening; the
plan does not certify ownership from matching metadata alone.

Observation checks include a final reread of the canonical fingerprint, artifact
counts, upload pointers, provision state, holder ids, and the complete companion candidate set (including a newly inserted second match). These detect observed
changes during evidence collection, but are not an execution fence. Any future
apply must recheck the complete reviewed plan under its owners' locks.

Each receipt includes the target and distinct composed pages, their revisions,
artifact counts, and `readerVisiblePageCount`: a potential upper bound from
published target/holder rows with nonempty stored text evidence, paired with
`readerVisiblePageCountStatus: "potential-upper-bound-reader-projection-unverified"`.
The command does not read ASTs or prove which payload the current reader selects;
its internal payload-address presence is not a hasDocument/rendering predicate. The summary deduplicates shared pages and
object keys. Deletion figures are upper bounds: live-pointer reuse and shared
packed storage must be handled by the later withdrawal owner. No pack file is
scheduled for deletion. Derived-row counts are listed by kind; receipt/analysis
invalidation is distinct from deleting reference rows.

Own-document refill costs one first-attempt PDF request per eligible target,
shared at the existing `justice-sk`500ms request interval. Retries, missing
companions and holder refills need separate budgets; the report says so rather
than inventing a total. Plan itself makes zero publisher requests. Existing
complete search responses may remain cached for30seconds during a later repair.

The holder refactor moves only the existing root lookup, optional docket fence
and holder SELECT into `supplement-holder-discovery.ts`. Erasure calls the
`docket-fenced` branch with the same ordering and predicates; plan calls
`snapshot`, which takes no advisory or row locks. It performs no write, source
lease, erasure or withdrawal. Review the erasure caller's unchanged semantics
specifically; its existing tests remain, with an additional fixture comparing
the snapshot holder set and the erasure result.
