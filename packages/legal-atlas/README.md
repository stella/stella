<p align="center">
  <img src="https://raw.githubusercontent.com/stella/stella/main/.github/assets/banners/legal-atlas.webp" alt="stll/legal-atlas" width="100%" />
</p>

# @stll/legal-atlas

Shared definitions for Stella's public legal corpus:

- `./runners/registry`: the corpus runner registry (names, status, and
  descriptions of the jobs `@stll/legal-atlas-runner` can run).
- `./corpus`: corpus document kinds, projection kinds, and the `CorpusAst`
  union over `@stll/legal-ast`.
- `./provision-citation-grammars`: per-jurisdiction grammars for statute
  provision citations.
- `./provision-citation-profile`, `./cz-provision-citation-profile`,
  `./sk-provision-citation-profile`: jurisdiction profiles (citation
  vocabulary, act aliases and titles with their cited-date windows, anchor
  schemes).
- `./provision-path-schema`: the stored form of a national provision
  selection, checked against an admitted profile.

Source adapters and parsers are not here: the case-law adapters live in
`apps/api/src/handlers/case-law/ingestion/adapters`.

## Runner Image

Legal Atlas runtime jobs live in `@stll/legal-atlas-runner`, a small Bun app
that wraps this package for Docker and scheduled tasks.

```sh
docker build -f apps/legal-atlas-runner/Dockerfile -t stella-legal-atlas .
docker run --rm stella-legal-atlas list
```

Runner slots:

```text
case-law-ingest                   implemented
statute-ingest                    reserved
search-index                      reserved
```

Each runner can become its own service, scheduled task, or local job while
sharing this package boundary.

## Local Commands

```sh
bun --filter @stll/legal-atlas test
bun --filter @stll/legal-atlas-runner smoke
bun --filter @stll/legal-atlas-runner start -- list
bun --filter @stll/legal-atlas-runner start -- run case-law-ingest
```

The case-law ingestion daemon is wired through `@stll/legal-atlas-runner`;
its adapters, persistence, and search dependencies live behind API modules.

## Package Boundaries

- Persisted legal document shapes live in `@stll/legal-ast`.
- API route handlers and UI code do not live here.
- Search engine details stay behind provider-neutral indexing code.

## Statute Citation Grammars

`PROVISION_CITATION_GRAMMARS` is total over the case-law jurisdictions: each
entry declares how that jurisdiction prints a provision, which abbreviations
its courts use for its own acts, which gazette names a work, and which anchor
a parsed reference lands on in the statute AST. A jurisdiction without a
grammar is an explicit `unsupported` entry; its decisions read citations as
text rather than through another country's typography.

To onboard a jurisdiction, replace its entry with
`createProvisionCitationGrammar({ … })` and add its fixture sentence to the
grammar test. A grammar only belongs to a jurisdiction whose acts the
legislation corpus can open.

## Stored Provision Paths

`encodeProvisionSelection` and `decodeProvisionSelection` store a
provision selection as `{"version":1,"kind":"section-path","selection":{…}}`.
The envelope holds exactly those three keys, once each, in that order. A
reader checks it before the payload:

- Stored text past `MAX_STORED_SELECTION_BYTES` (8192 UTF-8 bytes) is
  `malformed` and is not parsed.
- A well-formed envelope of a version or kind the reader does not know
  decodes to `unknown-variant`. A consumer degrades that one target.
- Anything else that is not the canonical encoding of a selection the
  profile can spell decodes to `malformed`.

Encode and decode share one check. Within the stated abuse bounds (values
of at most 64 characters, safe integers, the byte limit above), a
selection is stored when one of the profile's readers emits it: the
provision resolver, or its jurisdiction's extraction grammar, each by its
own patterns. Values are stored in the readers' normalised form: lower
case, with no leading zeros.

A path may be stored before its profile is known, for instance before its
act or citing country is read. `encodeProvisionSelectionWire` and
`decodeProvisionSelectionWire` write and read the same envelope and bytes
with no profile. They check the schema, the abuse bounds and the form any
profile's readers store values in. `checkProvisionSelection` asks later
whether an admitted profile can spell the selection, and answers with a
typed refusal when it cannot. `encodeProvisionSelection` and
`decodeProvisionSelection` behave as the wire layer followed by that
check.

Version 1 `section-path` holds:

- a section or an article, with the book, capital suffix, superscript and
  paragraph its profile declares;
- the subsection, letter and point levels, with a sentence.

It does not hold:

- a level below a letter, such as a Polish tiret;
- a multi-letter Hungarian alpont such as `ca` (a single letter, or the
  Czech `ch`, is held).

Those arrive with the profiles that read them, as an additive new kind or
a new version, never by loosening this one.

## License

Apache-2.0
