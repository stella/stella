# Companies House fixtures

Every fixture here is synthetic: invented companies, people, addresses
and identifiers in the documented REST field names of the
[Companies House Public Data API](https://developer-specs.company-information.service.gov.uk/companies-house-public-data-api/reference).
Paginated responses are trimmed to five items so they stay readable in
diffs.

- `company-active.json`: `GET /company/{number}` for an active plc with
  previous names.
- `company-renamed.json`: an active private company whose office sits on
  two address lines, with previous-name history.
- `company-dissolved.json`: a dissolved company, for the `dissolved`
  status arm.
- `company-missing.json`: the JSON error envelope Companies House sends
  with a 404, so the upstream-message parser has something to read.
- `officers.json`: `GET /company/{number}/officers`, five current
  officers.
- `search.json`: `GET /search/companies`, five hits including a
  dissolved company and a `BR` UK establishment.
- `full-sections.json`: officers, reported control, PSC statements and
  charges. Officer rows carry the private fields the API returns so
  tests can check they are not forwarded.
