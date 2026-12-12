---
"@stll/chat": patch
---

Configure Zod jitless mode directly inside `@stll/chat/resume-contract` before AG-UI interrupt schema parsing so host applications do not need to import `zod` eagerly at startup.
