---
"@stll/cli": patch
---

`read_statute_provisions` and `read_provision_history` results state the consolidation's own status as `documentStatus`, beside the `status` of the read. `fetch` and `resolve_law_citation` state it too, each entry in a `read_statute` result's `versions` carries its `status`, and `resolve_law_citation` names the recorded window `versionValidFrom` and `versionValidTo`; `inForce` keeps the same dates.
