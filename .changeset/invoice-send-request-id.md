---
"@stll/cli": minor
---

`invoices.sends.create` accepts a `requestId`: a repeated call with the same id returns the send it already made instead of emailing the recipients again.
