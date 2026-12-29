# Prepare a document restoration plan

This command prepares a finite private report for an explicit list of decisions.
It has no apply mode, production writes, publisher client or maintenance lease.
Every database transaction uses the existing `openCaseLawReadOnlySession` with bounded-read options: READ ONLY and server guards precede shared schema-lane admission. Admission uses a nonblocking try retried within a one-second budget. A single attempt can take longer when the connection itself is slow: driver, pool and network waits are not cancelled by that retry budget or the abort signal. A busy lane eventually produces the typed `CorpusSchemaLaneUnavailableError`; there is no hard one-second refusal or whole-process deadline. No maintenance lease or other advisory lock is acquired.

The plan requests a 2-second statement limit, a 5-second transaction limit, a 1-second idle-in-transaction limit and a 1-second ordinary-lock limit. The timeout owner may clamp these down to pool policy. Guard setup happens before acquiring the shared lane; after a grant the server-enforced transaction deadline is at most 5 seconds away. No transaction contains object reads, sleeps, publisher calls or evidence processing: it collects database values and commits. Evidence objects are read after commit, and final database validation uses fresh bounded transactions. A migration can wait for the current shared transaction, at most its remaining 5-second deadline; an interrupted client cannot keep that server transaction alive indefinitely. Network/pool admission can delay the process outside the lane; those delays do not hold the schema lock.

```sh
bun run apps/api/src/scripts/plan-decision-body-restoration.ts \
  --manifest /private/manifest.json --out-dir /private/new-plan-directory
```

Use the normal API runtime environment and a read-only database role. The output
directory must not exist; it is created with mode0700, and receipt files use
mode0600 and exclusive creation. Its parent must already exist, be owned by the running user, and have no group or other write permission; otherwise admission refuses with `unsafe-output-parent` before creating a reader or output. Use a trusted, non-shared location whose ancestry the operator controls. Descriptor-anchored writes are not provided; a hostile local process running as the same user is outside this contract. Input manifests and output destinations are checked by resolved real paths and repository ancestry (including worktree Git files, bare repositories and parent symlinks); paths inside a repository are refused before any artifact or database reader is created. Keep all inputs and outputs private. A failure
leaves partial receipts without a completed summary; it does not authorize an
apply. Use a new directory when repeating a plan.

The JSON input is an array of at most1000 unique entries (at most4MiB). UUID decision and source ids are canonicalized to lower case inside the input schema, before uniqueness and publisher-identity comparison. Case variants of one decision are duplicates. Each entry
has `decisionId`, REQUIRED `expectedContentHash` and `publisher` fields freezing
`sourceId`, `sourceDocumentId`, `sourceRawS3Key`, `documentUrl`, `courtId`,
`caseNumber`, and `language`. Missing values are refused; current values are
never substituted for census evidence. `classification` includes the original `recordCourtId`/`recordDocket` (checked against the current row) and `type: "clear-conflict"`,
`attachedCourtId`, `evidenceSha256` (the independent classification receipt's
digest), and `openingSha256` (SHA256 of the UTF-8 first190 Unicode code points
of the text classified). The latter must match the current authoritative text.
Other classifications and unknown fields are rejected. Current refill cost
policy is restricted to `sk-courts`; other sources receive a typed refusal.

Never run this plan during a deployment or migration. The operator runner must refuse while a deployment is in progress. A migration would wait for the current shared transaction. Reads use independent short transactions protected individually by the schema lane, so they are not one migration-consistent snapshot across the entire run. Every receipt and summary records `readConsistency.type: "schema-lane-per-transaction"` and `migrationConsistentAcrossPlan: false`, the database identity and ordered applied-migration ledger digest/count/name observed at start and end. An empty or unreadable ledger refuses the run; differing observations refuse every collected proposal as `schema-drift`. Matching observations do not prove that no migration was in progress between them. No proposal file is emitted until the ending observation is known.

Holder discovery is limited to 33 metadata rows as an overflow probe. More than the provisional cap of 32 distinct holders yields `holder-limit-exceeded` before any body/object read; final validation also refuses growth beyond the cap. The cap is operational policy pending measurement, not an asserted population maximum. Erasure's existing unlimited selector remains unchanged.

For a completed candidate with H holders, database work uses `8 + 2H` transactions, plus up to `H + 2` text/tombstone read transactions; initialization and the two ledger observations add 3 per run. Thus N manifest entries and cap C give an upper bound of `3 + N(10 + 3C)` granted work/read transactions (106,003 at N=1000 and C=32). Refused admission attempts are additional short transactions that acquire no shared lock; object transport occurs outside them. This is a count/cost bound, not a process-time guarantee. Each individual held shared lock remains limited by the server's 5-second transaction deadline. A queued exclusive migration stops new shared grants, so consecutive planning transactions cannot starve it. The 30-minute admission signal is not a driver/network deadline. Receipts record these limits and the absence of a hard admission deadline.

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

Every receipt and summary includes typed code provenance. Source mode records the selected source-file digests. A release artifact uses the existing build-kind owner and records the canonical version/commit build stamps, refusing missing or invalid stamps; it never opens source files. These are deployment-reported stamps, not a measured image digest. The operator execution receipt must separately identify the immutable released API image/task definition. The companion image-packaging change includes the command in the existing operator bundles; wait for its production release before running from an API image.

Each receipt includes the target and distinct composed pages, their revisions,
artifact counts, and `readerVisiblePageCount`: a potential upper bound from
published target/holder rows with nonempty stored text evidence, paired with
`readerVisiblePageCountStatus: "potential-upper-bound-reader-projection-unverified"`.
The command does not read ASTs or prove which payload the current reader selects;
its internal payload-address presence is not a hasDocument/rendering predicate. The summary deduplicates shared pages and
object keys. A repeated page must have identical frozen observations across entries; differing observations refuse the run with `inconsistent-page-observations` before any proposal receipt is written. The private `refusal.json` and typed error identify the repeated page and both conflicting manifest decision ids, without document text. The refusal file also binds the input and code provenance; there is no completed summary. Deletion figures are upper bounds over the recorded observations: live-pointer reuse and shared
packed storage must be handled by the later withdrawal owner. No pack file is
scheduled for deletion. Derived-row counts are listed by kind; receipt/analysis
invalidation is distinct from deleting reference rows. Each page's counts come from its own short read transaction. Counts across pages are independent observations, not the contents of one point-in-time database snapshot; their sum need not have existed simultaneously. This basis is typed in each proposal's `cost.countBasis`, every receipt's `readConsistency.countBasis`, and the summary's `derivedRowCountBasis` (`independent-page-transactions`, `pointInTimeAcrossPages: false`). These are planning estimates over frozen observed pages, not an authoritative current global total; apply must independently recheck every frozen revision.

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

After a checked reread or restore changes the decision text, law links update automatically and are outside the restore receipt.
