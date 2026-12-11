import { ACTION_DESKTOP_PATHS } from "@/api/lib/rate-limit/action-desktop-paths";
import type { ActionKind } from "@/api/lib/rate-limit/action-kinds";

/**
 * The action kinds whose model work goes through the customer completion
 * owner (`customer-completion.ts`), so they run on the acting member's
 * computer when it can take them. A kind joins this list when its call sites
 * do, and leaves `NOT_YET_OWNED_KINDS` in the same change.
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
  "chat.table-chart",
  "chat.span-edit",
  "clauses.rewrite",
  "versions.summarize",
  "templates.suggest-fields",
  "properties.suggest-prompt",
  "case-law.search-refine",
  "case-law.search-expand",
  "search.refine",
  "search.summarize",
] as const satisfies readonly ActionKind[];

/**
 * The kinds a member's computer can serve (`completion` or `agent`) that do
 * not go through the owner yet: a shrink-only backlog the ownership census
 * pins, so a kind can neither be added to it nor stay on it once owned.
 */
export const NOT_YET_OWNED_KINDS: readonly ActionKind[] = Object.keys(
  ACTION_DESKTOP_PATHS,
)
  .filter((kind): kind is ActionKind => kind in ACTION_DESKTOP_PATHS)
  .filter(
    (kind) =>
      ACTION_DESKTOP_PATHS[kind].mode !== "none" &&
      !OWNED_COMPLETION_KINDS.some((owned) => owned === kind),
  );
