import type { GrantableBuiltInChatToolName } from "@stll/api-contract/chat-tool-grants";
import { isOwnKey } from "@stll/api-contract/own-key";

import type { TranslationKey } from "@/i18n/types";

/** What a permission for one of stella's steps lets AI do, as people read it.
 *  The title of a step that runs in a chat is a name of its own. */
const STEP_PERMISSION_NAME_KEYS = {
  add_matter_member: "chat.tool.add_matter_member",
  add_comment: "chat.approval.steps.addComment",
  boe_find_related_laws: "chat.approval.steps.spanishAmendments",
  boe_get_law: "chat.approval.steps.spanishRead",
  boe_get_law_block: "chat.approval.steps.spanishArticle",
  boe_get_law_structure: "chat.approval.steps.spanishContents",
  boe_search_legislation: "chat.approval.steps.spanishSearch",
  borme_get_summary: "chat.approval.steps.spanishGazette",
  business_registry_lookup: "chat.approval.steps.registrySearch",
  calendar_free_busy: "chat.approval.steps.calendarFree",
  calendar_list_events: "chat.approval.steps.calendarEvents",
  counterparty_check: "chat.approval.steps.counterparty",
  "create-current-skill-resource": "chat.approval.steps.skillAddFile",
  create_matter_document: "chat.approval.steps.createDocument",
  create_reader_annotation: "chat.tool.create_reader_annotation",
  fetch_url: "chat.approval.steps.readPage",
  fill_template: "chat.approval.steps.fillTemplate",
  list_business_registry_filings: "chat.approval.steps.filingsList",
  lookup_court_proceeding: "chat.approval.steps.courtProceeding",
  normattiva_get_act: "chat.approval.steps.italianRead",
  normattiva_list_act_types: "chat.approval.steps.italianTypes",
  normattiva_search_legislation: "chat.approval.steps.italianSearch",
  read_business_registry_filing: "chat.approval.steps.filingRead",
  reformat_into_template: "chat.approval.steps.houseStyle",
  reply_comment: "chat.approval.steps.replyComment",
  resolve_comment: "chat.approval.steps.resolveComment",
  run_document_review: "chat.approval.steps.documentReview",
  save_skill_package: "chat.approval.steps.saveSkill",
  "search-all-past-chats": "chat.approval.steps.searchChats",
  "update-current-skill-body": "chat.approval.steps.skillInstructions",
  "update-current-skill-resource": "chat.approval.steps.skillFiles",
  "update-entity-fields": "chat.approval.steps.updateDetails",
  web_search: "settings.connections.permissions.search",
} as const satisfies Record<GrantableBuiltInChatToolName, TranslationKey>;

/** Null for a stored name that is no step a permission can cover: one renamed
 *  or taken out since, or one this page is too old to know. */
export const stepPermissionNameKey = (toolName: string) =>
  isOwnKey(STEP_PERMISSION_NAME_KEYS, toolName)
    ? STEP_PERMISSION_NAME_KEYS[toolName]
    : null;
