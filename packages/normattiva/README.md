# @stll/normattiva

Request construction and response parsing for the Normattiva OpenData API
(Italian consolidated legislation).

## What lives here

- `searchLegislation`, `getActByUrn` and `listActTypes`: one request each to
  the public, keyless API, sent through a transport the caller supplies. Each
  returns a `Result`; a failure is never an empty value.
- The NIR URN grammar the API resolves (`buildActUrn`), the rewrite of the
  spellings normattiva.it prints in its own links, and the table of codes
  whose articles live in an annex of the enacting act (`buildCodeArticleUrn`).
- Recorded exchanges under `src/__fixtures__`, and the tests that pin the
  behaviour against them.

```
urn:nir:stato:<tipo>:<YYYY-MM-DD | YYYY>;<numero>[:<annex>]~art<N>[!vig=YYYY-MM-DD | @originale]
```

`<tipo>` is the act denomination in lower case with dots for spaces
(`decreto.legislativo`). `:<annex>` is Normattiva's own index, not the legal
"Allegato N": the Codice civile is annex 2 of R.D. 262/1942.

## What does not

The outbound call: authority to make it, its deadline and its transfer limit
belong to the caller's transport. Texts come without warranty of completeness
or currency; the _Gazzetta Ufficiale_ is the authoritative source.

## License

Apache-2.0
