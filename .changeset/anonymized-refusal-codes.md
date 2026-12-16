---
"@stll/anonymize-chat": minor
---

Every refusal at the anonymized boundary has its own code, and `CHAT_TRANSPORT_ERROR_OFFERS_RAW_SEND` says which ones a client may offer to send without anonymization; this replaces `createThirdPartyBoundaryRefusalPayload`, `isThirdPartyBoundaryRefusalPayload` and `isThirdPartyBoundaryRefusalError`, removed from `@stll/anonymize-chat` in this release.
