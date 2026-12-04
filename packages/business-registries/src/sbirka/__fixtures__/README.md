# Czech collection of deeds fixtures

The pages follow the markup of the Ministry of Justice public register: the
company search result, the filing table and the filing detail sections. The
company, its IČO, the filing references and the document identifiers are
placeholders, and download tokens are replaced.

- `search-company.html` is a search with one company result.
- `search-empty.html` is a search with no result.
- `filings-company.html` is a filing list with three rows.
- `detail-xhtml.html` is a filing detail with an XHTML attachment.
- `detail-pdf.html` is a filing detail with a PDF attachment.

Tests combine the two attachment links to exercise a multiple-file detail and
remove the digital marker and content section to exercise undigitized
filings. `unexpected-page.html` is a synthetic page with a challenge form in
place of results.
