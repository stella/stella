# Polish consolidation snapshots

Use the [Sejm ELI API](https://api.sejm.gov.pl/eli_pl.html) to follow the
consolidation notices of selected acts. Each notice must link back to its work,
name a legal-status date and supply a single T PDF. The source retains the whole
publication, including the introductory notice, and both metadata responses.
A U file can change independently and cannot substantiate historical wording.

From `apps/api` with the corpus database and storage configured, run

```sh
bun src/scripts/ingest-polish-eli.ts register
bun src/scripts/ingest-polish-eli.ts sync
bun src/scripts/ingest-polish-eli.ts list DU/1964/93
bun src/scripts/ingest-polish-eli.ts read DU/1964/93 2013-11-13
```

Registration leaves existing records untouched. The initial selection covers the
Civil Code and Code of Civil Procedure. The source descriptor disallows public
redistribution and AI use. Public admission stays separate from corpus loading.

Repeat sync while the returned cursor advances. A held cursor indicates an
incomplete read or write. Resolve the cause before retrying. A null cursor after
the last notice completes a pass. Starting another pass revisits the selected
works and lets the corpus writer deduplicate unchanged observations.

List shows each imported legal-status day, publication identifier, notice URL and PDF link.
Read accepts only dates listed by the publisher. A one-day window limits the
evidence available in this source. It says nothing about repeal, expiry, or
changes between publications. The current status of the act is unknown here.
