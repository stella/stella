/**
 * The action kinds whose model work goes through the API's customer completion
 * owner (`customer-completion.ts`), so they run on the acting member's
 * computer when it can take them. A kind joins this list when its call sites
 * do, and leaves `NOT_YET_OWNED_KINDS` (`local-run-backlog.ts`) in the same
 * change, with its entry in the web's local run scenarios
 * (`apps/web/e2e/local-run/scenarios.ts`), which are total over this list.
 */
export const OWNED_COMPLETION_KINDS = [
  "documents.describe",
  "time-entries.polish-narrative",
  "chat.generate-thread-title",
  "chat.improve-prompt",
  "chat.suggest-thread-title",
  "chat.suggested-prompts",
  "chat.thread-recap",
  "email.ask",
  "email.draft-reply",
  "email.summarize",
  "skills.draft-from-chat",
  "skills.generate-draft",
  "skills.propose-from-comments",
  "skills.rewrite-resource",
  "skills.suggest-improvements",
  "skills.suggest-law-change",
  "chat.table-chart",
  "chat.span-edit",
  "clauses.rewrite",
  "library.read-title-page",
  "versions.summarize",
  "templates.suggest-fields",
  "templates.prefill",
  "templates.fill",
  "report-export.start",
  "report-export.background",
  "entities.suggest-placements",
  "contacts.extract-power-of-attorney",
  "properties.suggest-prompt",
  "case-law.search-refine",
  "case-law.search-expand",
  "search.refine",
  "search.summarize",
] as const;
