---
"@stll/cli": minor
---

Contact updates name the version they were read at: `save_contact` takes `expected_updated_at` with `contact_id`, `contacts.update` takes `expectedUpdatedAt`, and `read_contact` and `save_contact` return `updatedAt`. A contact changed in between is refused and nothing is saved.
