/**
 * AI work that runs in the cloud only, although the member's own coding agent
 * could serve it. The lists only shrink: the `local-run-backlog` ratchet
 * compares every name with the merge base and takes no allowance, so new AI
 * work ships with its local run.
 *
 * The ratchet reads this file as text: keep every entry a literal.
 */

/** Action kinds that do not go through the customer completion owner yet. */
export const NOT_YET_OWNED_KINDS = [
  "bilingual.background",
  "bilingual.prepare",
  "bilingual.start",
  "billing.activity-drafts",
  "case-law.analysis",
  "case-law.research-answers",
  "cells.translate",
  "chat.background",
  "dictation.cleanup",
  "document-reviews.background",
  "document-reviews.parties",
  "document-reviews.propose-positions",
  "document-reviews.start",
  "document-translation.background",
  "document-translation.start",
  "documents.bounding-boxes",
  "documents.scan-deadlines",
  "documents.suggest-name",
  "editor.autocomplete",
  "list-fact-extraction.background",
  "list-fact-extraction.start",
  "list-verification.background",
  "list-verification.recheck",
  "list-verification.start",
  "playbooks.derive-ask",
  "properties.preview",
  "report-export.background",
  "report-export.start",
  "skill-blind-tests.background",
  "skill-blind-tests.start",
  "templates.fill",
  "workflow.background",
  "workflow.start",
] as const;

/**
 * Kinds that already run on the member's computer without going through the
 * owner under their own name, each with the file that hands the work over and
 * the call it does that with (`owned-kinds.test.ts` reads both there). The
 * ratchet counts them with the backlog: a move here lowers nothing, and no
 * other kind may join.
 */
export const OWN_PATH_KINDS = [
  {
    // The turn runs there as a chat run, with its tools and its session.
    kind: "chat.send",
    file: "handlers/chat/local-run-chunks.ts",
    call: "control.startRun",
  },
  {
    // A manual run's AI steps are the owner's completions; an automated run
    // acts for no member and has only the cloud.
    kind: "flow.background",
    file: "lib/flows/flow-executor.ts",
    call: "generateCustomerText",
  },
  {
    // Asks no model itself: it admits the run whose steps the executor runs.
    kind: "flow.start",
    file: "handlers/flows/runs/start.ts",
    call: "refusalBeforeStart",
  },
] as const;

/** Typed decisions asked without the owner's completion, by decision id. */
const CLOUD_ONLY_DECISIONS = [
  "case-law.citation-check",
  "case-law.research-answers",
  "lists.verification.verdict",
  "template.condition",
  "workflow.table-batch",
] as const;
export type CloudOnlyDecisionId = (typeof CLOUD_ONLY_DECISIONS)[number];

export const CLOUD_ONLY_CHAT_TOOL = "cloud_only";

/**
 * Chat tools written by hand, run by the server or by the member's client, with
 * the local run's own feature that replaces each one. A `cloud_only` tool never
 * reaches a local run, which has at most the registry's own tool over the same
 * data. A new tool belongs in the MCP registry, which serves both a cloud turn
 * and a local run.
 */
export const HAND_WRITTEN_CHAT_TOOLS = {
  add_comment: CLOUD_ONLY_CHAT_TOOL,
  "ask-user": "member_question",
  boe_find_related_laws: CLOUD_ONLY_CHAT_TOOL,
  boe_get_law: CLOUD_ONLY_CHAT_TOOL,
  boe_get_law_block: CLOUD_ONLY_CHAT_TOOL,
  boe_get_law_structure: CLOUD_ONLY_CHAT_TOOL,
  boe_search_legislation: CLOUD_ONLY_CHAT_TOOL,
  borme_get_summary: CLOUD_ONLY_CHAT_TOOL,
  business_registry_lookup: CLOUD_ONLY_CHAT_TOOL,
  calendar_free_busy: CLOUD_ONLY_CHAT_TOOL,
  calendar_list_events: CLOUD_ONLY_CHAT_TOOL,
  connect_connector: CLOUD_ONLY_CHAT_TOOL,
  counterparty_check: CLOUD_ONLY_CHAT_TOOL,
  "create-current-skill-resource": CLOUD_ONLY_CHAT_TOOL,
  "create-document": "output_files",
  create_matter_document: CLOUD_ONLY_CHAT_TOOL,
  describe_template: CLOUD_ONLY_CHAT_TOOL,
  discover_tools: CLOUD_ONLY_CHAT_TOOL,
  execute_typescript: CLOUD_ONLY_CHAT_TOOL,
  "expand-chat-history": CLOUD_ONLY_CHAT_TOOL,
  fetch_url: "web_access",
  fill_template: CLOUD_ONLY_CHAT_TOOL,
  find_text: CLOUD_ONLY_CHAT_TOOL,
  get_document_outline: CLOUD_ONLY_CHAT_TOOL,
  list_business_registry_filings: CLOUD_ONLY_CHAT_TOOL,
  list_connectable_connectors: CLOUD_ONLY_CHAT_TOOL,
  list_stories: CLOUD_ONLY_CHAT_TOOL,
  list_templates: CLOUD_ONLY_CHAT_TOOL,
  "load-skill": CLOUD_ONLY_CHAT_TOOL,
  lookup_court_proceeding: CLOUD_ONLY_CHAT_TOOL,
  normattiva_get_act: CLOUD_ONLY_CHAT_TOOL,
  normattiva_list_act_types: CLOUD_ONLY_CHAT_TOOL,
  normattiva_search_legislation: CLOUD_ONLY_CHAT_TOOL,
  "read-skill-resource": CLOUD_ONLY_CHAT_TOOL,
  read_business_registry_filing: CLOUD_ONLY_CHAT_TOOL,
  read_changes: CLOUD_ONLY_CHAT_TOOL,
  read_comments: CLOUD_ONLY_CHAT_TOOL,
  read_document: CLOUD_ONLY_CHAT_TOOL,
  read_section: CLOUD_ONLY_CHAT_TOOL,
  read_site_notes: CLOUD_ONLY_CHAT_TOOL,
  read_story: CLOUD_ONLY_CHAT_TOOL,
  read_template: CLOUD_ONLY_CHAT_TOOL,
  reply_comment: CLOUD_ONLY_CHAT_TOOL,
  request_secret: CLOUD_ONLY_CHAT_TOOL,
  resolve_comment: CLOUD_ONLY_CHAT_TOOL,
  review_folder_consistency: CLOUD_ONLY_CHAT_TOOL,
  save_site_notes: CLOUD_ONLY_CHAT_TOOL,
  save_skill_package: CLOUD_ONLY_CHAT_TOOL,
  "search-all-past-chats": CLOUD_ONLY_CHAT_TOOL,
  "search-chat-history": CLOUD_ONLY_CHAT_TOOL,
  "search-past-chats": CLOUD_ONLY_CHAT_TOOL,
  show_app: CLOUD_ONLY_CHAT_TOOL,
  show_in_document: CLOUD_ONLY_CHAT_TOOL,
  show_visual: CLOUD_ONLY_CHAT_TOOL,
  skill_build: CLOUD_ONLY_CHAT_TOOL,
  spawn_subagents: "subagents",
  suggest_changes: CLOUD_ONLY_CHAT_TOOL,
  suggest_template_fields: CLOUD_ONLY_CHAT_TOOL,
  "update-current-skill-body": CLOUD_ONLY_CHAT_TOOL,
  "update-current-skill-resource": CLOUD_ONLY_CHAT_TOOL,
  "update-entity-fields": CLOUD_ONLY_CHAT_TOOL,
  "use-browser": "browser",
  use_connector_secret: CLOUD_ONLY_CHAT_TOOL,
  validate_skill_package: CLOUD_ONLY_CHAT_TOOL,
  web_search: "web_access",
} as const;
