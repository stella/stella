---
"@stll/agent-input": minor
---

Every ask now carries `reason`, a closed word from the new `AGENT_INPUT_REFUSAL_REASON` set, and `AgentInputNormalizationIssue` carries it too; `isAgentInputRefusalReason` checks a value read off the wire. `askForFix` requires the reason. Enum values read across word separators, a placeholder in a closed property reads as absent on an optional read, and `normalizeCountry` reads corpus jurisdiction adjectives, locale-tag regions and one-item lists while asking about two countries in one input. `readFlatEntryAsBatch` reads one entry sent beside its batch as a batch of that entry.
