import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  type AuditAction,
  type AuditResourceType,
  isAuditNamedResourceKind,
} from "@stll/api-contract/audit-log";

import type { TranslationKey } from "@/i18n/types";

export const AUDIT_ACTION_PROJECTIONS = {
  [AUDIT_ACTION.MCP_WEB_HANDOFF_CONFIRMATION_SHOWN]:
    "settings.organization.auditLogsSentenceConfirmationShown",
  [AUDIT_ACTION.MCP_WEB_HANDOFF_ISSUED]:
    "settings.organization.auditLogsSentenceIssued",
  [AUDIT_ACTION.MCP_WEB_HANDOFF_REDEEMED]:
    "settings.organization.auditLogsSentenceRedeemed",
  [AUDIT_ACTION.MCP_WEB_HANDOFF_REFUSED]:
    "settings.organization.auditLogsSentenceRefused",
  [AUDIT_ACTION.CREATE]: "settings.organization.auditLogsSentenceCreate",
  [AUDIT_ACTION.UPDATE]: "settings.organization.auditLogsSentenceUpdate",
  [AUDIT_ACTION.DELETE]: "settings.organization.auditLogsSentenceDelete",
  [AUDIT_ACTION.DOWNLOAD]: "settings.organization.auditLogsSentenceDownload",
  [AUDIT_ACTION.EXECUTE]: "settings.organization.auditLogsSentenceExecute",
  [AUDIT_ACTION.ACCESS]: "settings.organization.auditLogsSentenceAccess",
  [AUDIT_ACTION.CANCEL]: "settings.organization.auditLogsSentenceCancel",
  [AUDIT_ACTION.REVIEW]: "settings.organization.auditLogsSentenceReview",
  [AUDIT_ACTION.SYNTHETIC_SESSION_MINTED]:
    "settings.organization.auditLogsSentenceSessionCreated",
  [AUDIT_ACTION.LEGAL_HOLD_PLACED]:
    "settings.organization.auditLogsSentenceLegalHoldPlaced",
  [AUDIT_ACTION.LEGAL_HOLD_RELEASED]:
    "settings.organization.auditLogsSentenceLegalHoldReleased",
  [AUDIT_ACTION.TWO_FACTOR_ACCESS_REFUSED]:
    "settings.organization.auditLogsSentenceTwoFactorAccessRefused",
  [AUDIT_ACTION.TWO_FACTOR_RESET]:
    "settings.organization.auditLogsSentenceTwoFactorReset",
  [AUDIT_ACTION.AUTO_CONNECT_ISSUER_TRUSTED]:
    "settings.organization.auditLogsSentenceAutoConnectIssuerTrusted",
  [AUDIT_ACTION.AUTO_CONNECT_ISSUER_REMOVED]:
    "settings.organization.auditLogsSentenceAutoConnectIssuerRemoved",
  [AUDIT_ACTION.AUTO_CONNECT_TOKEN_ISSUED]:
    "settings.organization.auditLogsSentenceAutoConnectTokenIssued",
  [AUDIT_ACTION.AUTO_CONNECT_ACCOUNT_CREATED]:
    "settings.organization.auditLogsSentenceAutoConnectAccountCreated",
  [AUDIT_ACTION.AUTO_CONNECT_MEMBER_ACTIVATED]:
    "settings.organization.auditLogsSentenceAutoConnectMemberActivated",
  [AUDIT_ACTION.AI_CLIENT_POLICY_CHANGED]:
    "settings.organization.auditLogsSentenceAiClientPolicyChanged",
  [AUDIT_ACTION.AI_CLIENT_MEMBER_ACCESS_CHANGED]:
    "settings.organization.auditLogsSentenceAiClientMemberAccessChanged",
  [AUDIT_ACTION.AI_CLIENT_ACCESS_REFUSED]:
    "settings.organization.auditLogsSentenceAiClientAccessRefused",
  [AUDIT_ACTION.LOCAL_RUN_NETWORK_POLICY_REFUSED]:
    "settings.organization.auditLogsSentenceNetworkPolicyRefused",
} as const satisfies Record<AuditAction, TranslationKey>;

export const AUDIT_RESOURCE_PROJECTIONS = {
  [AUDIT_RESOURCE_TYPE.MCP_WEB_HANDOFF]:
    "settings.organization.auditResourceKinds.mcp_web_handoff",
  [AUDIT_RESOURCE_TYPE.SERVICE_OAUTH_CLIENT]:
    "settings.organization.auditResourceKinds.service_oauth_client",
  [AUDIT_RESOURCE_TYPE.LEGAL_RESOLVE]:
    "settings.organization.auditResourceKinds.legal_resolve",
  [AUDIT_RESOURCE_TYPE.AUDIT_LOG]: "settings.organization.auditLogs",
  [AUDIT_RESOURCE_TYPE.AGENT_SKILL]:
    "settings.organization.auditResourceKinds.agent_skill",
  [AUDIT_RESOURCE_TYPE.AGENT_SKILL_COMMENT]:
    "settings.organization.auditResourceKinds.agent_skill_comment",
  [AUDIT_RESOURCE_TYPE.AGENT_SKILL_PROPOSAL]:
    "settings.organization.auditResourceKinds.agent_skill_proposal",
  [AUDIT_RESOURCE_TYPE.AI_MEMORY]:
    "settings.organization.auditResourceKinds.ai_memory",
  [AUDIT_RESOURCE_TYPE.ANNOUNCEMENT]:
    "settings.organization.auditResourceKinds.announcement",
  [AUDIT_RESOURCE_TYPE.CONFLICT_CHECK]:
    "settings.organization.auditResourceKinds.conflict_check",
  [AUDIT_RESOURCE_TYPE.BILLING_CODE]:
    "settings.organization.auditResourceKinds.billing_code",
  [AUDIT_RESOURCE_TYPE.CASE_LAW_MATTER_LINK]:
    "settings.organization.auditResourceKinds.case_law_matter_link",
  [AUDIT_RESOURCE_TYPE.LEGISLATION_MATTER_LINK]:
    "settings.organization.auditResourceKinds.legislation_matter_link",
  [AUDIT_RESOURCE_TYPE.CASE_LAW_DECISION_ANNOTATION]:
    "settings.organization.auditResourceKinds.case_law_decision_annotation",
  [AUDIT_RESOURCE_TYPE.CASE_LAW_READER_ANSWER]:
    "settings.organization.auditResourceKinds.case_law_reader_answer",
  [AUDIT_RESOURCE_TYPE.CASE_LAW_RESEARCH_COLUMN]:
    "settings.organization.auditResourceKinds.case_law_research_column",
  [AUDIT_RESOURCE_TYPE.CHAT_FILE]:
    "settings.organization.auditResourceKinds.chat_file",
  [AUDIT_RESOURCE_TYPE.CHAT_MESSAGE]:
    "settings.organization.auditResourceKinds.chat_message",
  [AUDIT_RESOURCE_TYPE.CHAT_THREAD]:
    "settings.organization.auditResourceKinds.chat_thread",
  [AUDIT_RESOURCE_TYPE.CHAT_TOOL_EXECUTION]:
    "settings.organization.auditResourceKinds.chat_tool_execution",
  [AUDIT_RESOURCE_TYPE.CHAT_TOOL_GRANT]:
    "settings.organization.auditResourceKinds.chat_tool_grant",
  [AUDIT_RESOURCE_TYPE.CHAT_AGENT_PERMISSION]:
    "settings.organization.auditResourceKinds.chat_agent_permission",
  [AUDIT_RESOURCE_TYPE.CHAT_BROWSER_SITE_GRANT]:
    "settings.organization.auditResourceKinds.chat_browser_site_grant",
  [AUDIT_RESOURCE_TYPE.CHAT_BROWSER_SITE_NOTE]:
    "settings.organization.auditResourceKinds.chat_browser_site_note",
  [AUDIT_RESOURCE_TYPE.CHAT_LOCAL_FOLDER_APPROVAL]:
    "settings.organization.auditResourceKinds.chat_local_folder_approval",
  [AUDIT_RESOURCE_TYPE.CLAUSE]:
    "settings.organization.auditResourceKinds.clause",
  [AUDIT_RESOURCE_TYPE.CLAUSE_CATEGORY]:
    "settings.organization.auditResourceKinds.clause_category",
  [AUDIT_RESOURCE_TYPE.CLAUSE_TEMPLATE_LINK]:
    "settings.organization.auditResourceKinds.clause_template_link",
  [AUDIT_RESOURCE_TYPE.CLAUSE_VARIANT]:
    "settings.organization.auditResourceKinds.clause_variant",
  [AUDIT_RESOURCE_TYPE.CONTACT]:
    "settings.organization.auditResourceKinds.contact",
  [AUDIT_RESOURCE_TYPE.CONTACT_DIRECTORY]:
    "settings.organization.auditResourceKinds.contact_directory",
  [AUDIT_RESOURCE_TYPE.CORRESPONDENCE]:
    "workspaces.overview.activity.targets.correspondence",
  [AUDIT_RESOURCE_TYPE.DOCUMENT_ANNOTATION]:
    "settings.organization.auditResourceKinds.document_annotation",
  [AUDIT_RESOURCE_TYPE.DOCUMENT_TYPE]:
    "settings.organization.auditResourceKinds.document_type",
  [AUDIT_RESOURCE_TYPE.USAGE_ALLOCATION]:
    "settings.organization.auditResourceKinds.usage_allocation",
  [AUDIT_RESOURCE_TYPE.USAGE_ENTITLEMENT]:
    "settings.organization.auditResourceKinds.usage_entitlement",
  [AUDIT_RESOURCE_TYPE.USAGE_EVENT]:
    "settings.organization.auditResourceKinds.usage_event",
  [AUDIT_RESOURCE_TYPE.USAGE_PROVIDER_EVENT]:
    "settings.organization.auditResourceKinds.usage_provider_event",
  [AUDIT_RESOURCE_TYPE.DATA_EXPORT]:
    "settings.organization.auditResourceKinds.data_export",
  [AUDIT_RESOURCE_TYPE.DESKTOP_EDIT_SESSION]:
    "settings.organization.auditResourceKinds.desktop_edit_session",
  [AUDIT_RESOURCE_TYPE.BILINGUAL_TRANSLATION_RUN]:
    "settings.organization.auditResourceKinds.bilingual_translation_run",
  [AUDIT_RESOURCE_TYPE.DOCUMENT_TRANSLATION_RUN]:
    "settings.organization.auditResourceKinds.document_translation_run",
  [AUDIT_RESOURCE_TYPE.SKILL_BLIND_TEST]:
    "settings.organization.auditResourceKinds.skill_blind_test",
  [AUDIT_RESOURCE_TYPE.DOCUMENT_REVIEW_RUN]:
    "settings.organization.auditResourceKinds.document_review_run",
  [AUDIT_RESOURCE_TYPE.ENTITY]:
    "settings.organization.auditResourceKinds.entity",
  [AUDIT_RESOURCE_TYPE.ENTITY_VERSION]:
    "settings.organization.auditResourceKinds.entity_version",
  [AUDIT_RESOURCE_TYPE.EXPENSE]:
    "settings.organization.auditResourceKinds.expense",
  [AUDIT_RESOURCE_TYPE.FEEDBACK_REPORT]:
    "settings.organization.auditResourceKinds.feedback_report",
  [AUDIT_RESOURCE_TYPE.FIELD]: "settings.organization.auditResourceKinds.field",
  [AUDIT_RESOURCE_TYPE.FILE_COMPARISON]:
    "settings.organization.auditResourceKinds.file_comparison",
  [AUDIT_RESOURCE_TYPE.FLOW_DEFINITION]:
    "settings.organization.auditResourceKinds.flow_definition",
  [AUDIT_RESOURCE_TYPE.FLOW_RUN]:
    "settings.organization.auditResourceKinds.flow_run",
  [AUDIT_RESOURCE_TYPE.FOLIO_COLLAB_ROOM]:
    "settings.organization.auditResourceKinds.folio_collab_room",
  [AUDIT_RESOURCE_TYPE.SIGNAL]:
    "settings.organization.auditResourceKinds.signal",
  [AUDIT_RESOURCE_TYPE.INVOICE]:
    "settings.organization.auditResourceKinds.invoice",
  [AUDIT_RESOURCE_TYPE.OUTBOUND_ACTION]:
    "settings.organization.auditResourceKinds.outbound_action",
  [AUDIT_RESOURCE_TYPE.PERSONAL_API_KEY]:
    "settings.organization.auditResourceKinds.personal_api_key",
  [AUDIT_RESOURCE_TYPE.MACHINE_API_KEY]:
    "settings.organization.auditResourceKinds.machine_api_key",
  [AUDIT_RESOURCE_TYPE.LEGAL_HOLD]:
    "settings.organization.auditResourceKinds.legal_hold",
  [AUDIT_RESOURCE_TYPE.LEGAL_LIST]:
    "settings.organization.auditResourceKinds.legal_list",
  [AUDIT_RESOURCE_TYPE.LEGAL_LIST_GENERATION]:
    "settings.organization.auditResourceKinds.legal_list_generation",
  [AUDIT_RESOURCE_TYPE.LEGAL_LIST_ITEM]:
    "settings.organization.auditResourceKinds.legal_list_item",
  [AUDIT_RESOURCE_TYPE.LEGAL_LIST_VERIFICATION]:
    "settings.organization.auditResourceKinds.legal_list_verification",
  [AUDIT_RESOURCE_TYPE.MCP_CONNECTION]:
    "settings.organization.auditResourceKinds.mcp_connection",
  [AUDIT_RESOURCE_TYPE.MCP_GATEWAY_TOOL]:
    "settings.organization.auditResourceKinds.mcp_gateway_tool",
  [AUDIT_RESOURCE_TYPE.ORGANIZATION_ACCESS_STATE]:
    "settings.organization.auditResourceKinds.organization_access_state",
  [AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS]:
    "settings.organization.auditResourceKinds.organization_settings",
  [AUDIT_RESOURCE_TYPE.PDF_SIGNING_SESSION]:
    "settings.organization.auditResourceKinds.pdf_signing_session",
  [AUDIT_RESOURCE_TYPE.PLAYBOOK]:
    "settings.organization.auditResourceKinds.playbook",
  [AUDIT_RESOURCE_TYPE.PROPERTY]:
    "settings.organization.auditResourceKinds.property",
  [AUDIT_RESOURCE_TYPE.RATE_ENTRY]:
    "settings.organization.auditResourceKinds.rate_entry",
  [AUDIT_RESOURCE_TYPE.REPORT_EXPORT]:
    "settings.organization.auditResourceKinds.report_export",
  [AUDIT_RESOURCE_TYPE.RATE_TABLE]:
    "settings.organization.auditResourceKinds.rate_table",
  [AUDIT_RESOURCE_TYPE.SAVED_SEARCH]:
    "settings.organization.auditResourceKinds.saved_search",
  [AUDIT_RESOURCE_TYPE.SEARCH_HISTORY]:
    "settings.organization.auditResourceKinds.search_history",
  [AUDIT_RESOURCE_TYPE.LIBRARY_USAGE]:
    "settings.organization.auditResourceKinds.library_usage",
  [AUDIT_RESOURCE_TYPE.SELLER_PROFILE]:
    "settings.organization.auditResourceKinds.seller_profile",
  [AUDIT_RESOURCE_TYPE.SETTLEMENT_ACCOUNT]:
    "settings.organization.auditResourceKinds.settlement_account",
  [AUDIT_RESOURCE_TYPE.SAVED_TIME_NARRATIVE]:
    "settings.organization.auditResourceKinds.saved_time_narrative",
  [AUDIT_RESOURCE_TYPE.VAT_RATE]:
    "settings.organization.auditResourceKinds.vat_rate",
  [AUDIT_RESOURCE_TYPE.NUMBER_SERIES]:
    "settings.organization.auditResourceKinds.number_series",
  [AUDIT_RESOURCE_TYPE.STATUTE_ANNOTATION]:
    "settings.organization.auditResourceKinds.statute_annotation",
  [AUDIT_RESOURCE_TYPE.STYLE_SET]:
    "settings.organization.auditResourceKinds.style_set",
  [AUDIT_RESOURCE_TYPE.TEMPLATE]:
    "settings.organization.auditResourceKinds.template",
  [AUDIT_RESOURCE_TYPE.TEMPLATE_LOOKUP_FORMAT]:
    "settings.organization.auditResourceKinds.template_lookup_format",
  [AUDIT_RESOURCE_TYPE.TIME_ENTRY]:
    "settings.organization.auditResourceKinds.time_entry",
  [AUDIT_RESOURCE_TYPE.TIME_DAILY_TARGET]:
    "settings.organization.auditResourceKinds.time_daily_target",
  [AUDIT_RESOURCE_TYPE.TIME_TIMER]:
    "settings.organization.auditResourceKinds.time_timer",
  [AUDIT_RESOURCE_TYPE.USER_FILE]:
    "settings.organization.auditResourceKinds.user_file",
  [AUDIT_RESOURCE_TYPE.VIEW]: "settings.organization.auditResourceKinds.view",
  [AUDIT_RESOURCE_TYPE.VIEW_TEMPLATE]:
    "settings.organization.auditResourceKinds.view_template",
  [AUDIT_RESOURCE_TYPE.WORKSPACE]:
    "workspaces.overview.activity.targets.matter",
  [AUDIT_RESOURCE_TYPE.WORKSPACE_CONTACT]:
    "settings.organization.auditResourceKinds.workspace_contact",
  [AUDIT_RESOURCE_TYPE.WORKSPACE_MEMBER]:
    "settings.organization.auditResourceKinds.workspace_member",
  [AUDIT_RESOURCE_TYPE.WORK_OBLIGATION]:
    "settings.organization.auditResourceKinds.work_obligation",
  [AUDIT_RESOURCE_TYPE.LIBRARY_WORK]: "internalLibrary.title",
  [AUDIT_RESOURCE_TYPE.LIBRARY_EDITION]: "internalLibrary.editionLabel",
} as const satisfies Record<AuditResourceType, TranslationKey>;

type AuditSentence = {
  kind: AuditResourceType;
  action: AuditAction;
  plain: TranslationKey;
  /** The same sentence with the item's name, for kinds whose entries carry one. */
  named?: TranslationKey;
};

/**
 * What people do most, each as one sentence a translator writes whole. An
 * entry with no sentence here reads as its action, a colon and the item.
 */
const AUDIT_SENTENCES = [
  {
    kind: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
    action: AUDIT_ACTION.CREATE,
    plain: "settings.organization.auditSentences.organizationSettingsCreate",
  },
  {
    kind: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
    action: AUDIT_ACTION.UPDATE,
    plain: "settings.organization.auditSentences.organizationSettingsUpdate",
  },
  {
    kind: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
    action: AUDIT_ACTION.DELETE,
    plain: "settings.organization.auditSentences.organizationSettingsDelete",
  },
  {
    kind: AUDIT_RESOURCE_TYPE.AUDIT_LOG,
    action: AUDIT_ACTION.ACCESS,
    plain: "settings.organization.auditSentences.auditLogAccess",
  },
  {
    kind: AUDIT_RESOURCE_TYPE.AUDIT_LOG,
    action: AUDIT_ACTION.DOWNLOAD,
    plain: "settings.organization.auditSentences.auditLogDownload",
  },
  {
    kind: AUDIT_RESOURCE_TYPE.AGENT_SKILL,
    action: AUDIT_ACTION.CREATE,
    plain: "settings.organization.auditSentences.agentSkillCreate",
  },
  {
    kind: AUDIT_RESOURCE_TYPE.AGENT_SKILL,
    action: AUDIT_ACTION.UPDATE,
    plain: "settings.organization.auditSentences.agentSkillUpdate",
  },
  {
    kind: AUDIT_RESOURCE_TYPE.AGENT_SKILL,
    action: AUDIT_ACTION.DELETE,
    plain: "settings.organization.auditSentences.agentSkillDelete",
  },
  {
    kind: AUDIT_RESOURCE_TYPE.MACHINE_API_KEY,
    action: AUDIT_ACTION.CREATE,
    plain: "settings.organization.auditSentences.machineApiKeyCreate",
  },
  {
    kind: AUDIT_RESOURCE_TYPE.MACHINE_API_KEY,
    action: AUDIT_ACTION.UPDATE,
    plain: "settings.organization.auditSentences.machineApiKeyUpdate",
  },
  {
    kind: AUDIT_RESOURCE_TYPE.MACHINE_API_KEY,
    action: AUDIT_ACTION.DELETE,
    plain: "settings.organization.auditSentences.machineApiKeyDelete",
  },
  {
    kind: AUDIT_RESOURCE_TYPE.PERSONAL_API_KEY,
    action: AUDIT_ACTION.CREATE,
    plain: "settings.organization.auditSentences.personalApiKeyCreate",
  },
  {
    kind: AUDIT_RESOURCE_TYPE.PERSONAL_API_KEY,
    action: AUDIT_ACTION.DELETE,
    plain: "settings.organization.auditSentences.personalApiKeyDelete",
  },
  {
    kind: AUDIT_RESOURCE_TYPE.WORKSPACE,
    action: AUDIT_ACTION.CREATE,
    plain: "settings.organization.auditSentences.workspaceCreate",
    named: "settings.organization.auditSentences.workspaceCreateNamed",
  },
  {
    kind: AUDIT_RESOURCE_TYPE.WORKSPACE,
    action: AUDIT_ACTION.UPDATE,
    plain: "settings.organization.auditSentences.workspaceUpdate",
    named: "settings.organization.auditSentences.workspaceUpdateNamed",
  },
  {
    kind: AUDIT_RESOURCE_TYPE.WORKSPACE,
    action: AUDIT_ACTION.DELETE,
    plain: "settings.organization.auditSentences.workspaceDelete",
    named: "settings.organization.auditSentences.workspaceDeleteNamed",
  },
  {
    kind: AUDIT_RESOURCE_TYPE.CONTACT,
    action: AUDIT_ACTION.CREATE,
    plain: "settings.organization.auditSentences.contactCreate",
    named: "settings.organization.auditSentences.contactCreateNamed",
  },
  {
    kind: AUDIT_RESOURCE_TYPE.CONTACT,
    action: AUDIT_ACTION.UPDATE,
    plain: "settings.organization.auditSentences.contactUpdate",
    named: "settings.organization.auditSentences.contactUpdateNamed",
  },
  {
    kind: AUDIT_RESOURCE_TYPE.CONTACT,
    action: AUDIT_ACTION.DELETE,
    plain: "settings.organization.auditSentences.contactDelete",
    named: "settings.organization.auditSentences.contactDeleteNamed",
  },
  {
    kind: AUDIT_RESOURCE_TYPE.TEMPLATE,
    action: AUDIT_ACTION.CREATE,
    plain: "settings.organization.auditSentences.templateCreate",
    named: "settings.organization.auditSentences.templateCreateNamed",
  },
  {
    kind: AUDIT_RESOURCE_TYPE.TEMPLATE,
    action: AUDIT_ACTION.UPDATE,
    plain: "settings.organization.auditSentences.templateUpdate",
    named: "settings.organization.auditSentences.templateUpdateNamed",
  },
  {
    kind: AUDIT_RESOURCE_TYPE.TEMPLATE,
    action: AUDIT_ACTION.DELETE,
    plain: "settings.organization.auditSentences.templateDelete",
    named: "settings.organization.auditSentences.templateDeleteNamed",
  },
  {
    kind: AUDIT_RESOURCE_TYPE.TEMPLATE,
    action: AUDIT_ACTION.EXECUTE,
    plain: "settings.organization.auditSentences.templateExecute",
    named: "settings.organization.auditSentences.templateExecuteNamed",
  },
  {
    kind: AUDIT_RESOURCE_TYPE.INVOICE,
    action: AUDIT_ACTION.CREATE,
    plain: "settings.organization.auditSentences.invoiceCreate",
    named: "settings.organization.auditSentences.invoiceCreateNamed",
  },
  {
    kind: AUDIT_RESOURCE_TYPE.INVOICE,
    action: AUDIT_ACTION.UPDATE,
    plain: "settings.organization.auditSentences.invoiceUpdate",
    named: "settings.organization.auditSentences.invoiceUpdateNamed",
  },
  {
    kind: AUDIT_RESOURCE_TYPE.INVOICE,
    action: AUDIT_ACTION.DELETE,
    plain: "settings.organization.auditSentences.invoiceDelete",
    named: "settings.organization.auditSentences.invoiceDeleteNamed",
  },
  {
    kind: AUDIT_RESOURCE_TYPE.ENTITY,
    action: AUDIT_ACTION.CREATE,
    plain: "settings.organization.auditSentences.entityCreate",
    named: "settings.organization.auditSentences.entityCreateNamed",
  },
  {
    kind: AUDIT_RESOURCE_TYPE.ENTITY,
    action: AUDIT_ACTION.UPDATE,
    plain: "settings.organization.auditSentences.entityUpdate",
    named: "settings.organization.auditSentences.entityUpdateNamed",
  },
  {
    kind: AUDIT_RESOURCE_TYPE.ENTITY,
    action: AUDIT_ACTION.DELETE,
    plain: "settings.organization.auditSentences.entityDelete",
    named: "settings.organization.auditSentences.entityDeleteNamed",
  },
  {
    kind: AUDIT_RESOURCE_TYPE.ENTITY,
    action: AUDIT_ACTION.ACCESS,
    plain: "settings.organization.auditSentences.entityAccess",
    named: "settings.organization.auditSentences.entityAccessNamed",
  },
  {
    kind: AUDIT_RESOURCE_TYPE.ENTITY,
    action: AUDIT_ACTION.DOWNLOAD,
    plain: "settings.organization.auditSentences.entityDownload",
    named: "settings.organization.auditSentences.entityDownloadNamed",
  },
  {
    kind: AUDIT_RESOURCE_TYPE.PLAYBOOK,
    action: AUDIT_ACTION.CREATE,
    plain: "settings.organization.auditSentences.playbookCreate",
    named: "settings.organization.auditSentences.playbookCreateNamed",
  },
  {
    kind: AUDIT_RESOURCE_TYPE.PLAYBOOK,
    action: AUDIT_ACTION.UPDATE,
    plain: "settings.organization.auditSentences.playbookUpdate",
    named: "settings.organization.auditSentences.playbookUpdateNamed",
  },
  {
    kind: AUDIT_RESOURCE_TYPE.PLAYBOOK,
    action: AUDIT_ACTION.DELETE,
    plain: "settings.organization.auditSentences.playbookDelete",
    named: "settings.organization.auditSentences.playbookDeleteNamed",
  },
  {
    kind: AUDIT_RESOURCE_TYPE.CLAUSE,
    action: AUDIT_ACTION.CREATE,
    plain: "settings.organization.auditSentences.clauseCreate",
    named: "settings.organization.auditSentences.clauseCreateNamed",
  },
  {
    kind: AUDIT_RESOURCE_TYPE.CLAUSE,
    action: AUDIT_ACTION.UPDATE,
    plain: "settings.organization.auditSentences.clauseUpdate",
    named: "settings.organization.auditSentences.clauseUpdateNamed",
  },
  {
    kind: AUDIT_RESOURCE_TYPE.CLAUSE,
    action: AUDIT_ACTION.DELETE,
    plain: "settings.organization.auditSentences.clauseDelete",
    named: "settings.organization.auditSentences.clauseDeleteNamed",
  },
  {
    kind: AUDIT_RESOURCE_TYPE.EXPENSE,
    action: AUDIT_ACTION.CREATE,
    plain: "settings.organization.auditSentences.expenseCreate",
  },
  {
    kind: AUDIT_RESOURCE_TYPE.EXPENSE,
    action: AUDIT_ACTION.UPDATE,
    plain: "settings.organization.auditSentences.expenseUpdate",
  },
  {
    kind: AUDIT_RESOURCE_TYPE.EXPENSE,
    action: AUDIT_ACTION.DELETE,
    plain: "settings.organization.auditSentences.expenseDelete",
  },
  {
    kind: AUDIT_RESOURCE_TYPE.TIME_ENTRY,
    action: AUDIT_ACTION.CREATE,
    plain: "settings.organization.auditSentences.timeEntryCreate",
  },
  {
    kind: AUDIT_RESOURCE_TYPE.TIME_ENTRY,
    action: AUDIT_ACTION.UPDATE,
    plain: "settings.organization.auditSentences.timeEntryUpdate",
  },
  {
    kind: AUDIT_RESOURCE_TYPE.TIME_ENTRY,
    action: AUDIT_ACTION.DELETE,
    plain: "settings.organization.auditSentences.timeEntryDelete",
  },
  {
    kind: AUDIT_RESOURCE_TYPE.CHAT_THREAD,
    action: AUDIT_ACTION.CREATE,
    plain: "settings.organization.auditSentences.chatThreadCreate",
  },
  {
    kind: AUDIT_RESOURCE_TYPE.CHAT_THREAD,
    action: AUDIT_ACTION.UPDATE,
    plain: "settings.organization.auditSentences.chatThreadUpdate",
  },
  {
    kind: AUDIT_RESOURCE_TYPE.CHAT_THREAD,
    action: AUDIT_ACTION.DELETE,
    plain: "settings.organization.auditSentences.chatThreadDelete",
  },
  {
    kind: AUDIT_RESOURCE_TYPE.USER_FILE,
    action: AUDIT_ACTION.ACCESS,
    plain: "settings.organization.auditSentences.userFileAccess",
    named: "settings.organization.auditSentences.userFileAccessNamed",
  },
  {
    kind: AUDIT_RESOURCE_TYPE.USER_FILE,
    action: AUDIT_ACTION.DOWNLOAD,
    plain: "settings.organization.auditSentences.userFileDownload",
    named: "settings.organization.auditSentences.userFileDownloadNamed",
  },
] as const satisfies readonly AuditSentence[];

export const findAuditSentence = (action: string, kind: string) =>
  AUDIT_SENTENCES.find(
    (sentence) => sentence.action === action && sentence.kind === kind,
  );

export const isAuditAction = (value: string): value is AuditAction =>
  Object.hasOwn(AUDIT_ACTION_PROJECTIONS, value);

/**
 * The recorded fields that have a name in the member's language. Only these
 * are named on a closed row; ids, slugs and the rest wait in the opened one.
 */
const AUDIT_FIELD_LABELS = {
  amount: "billing.amount",
  category: "common.category",
  color: "contacts.fields.color",
  currency: "common.currency",
  date: "common.date",
  description: "common.description",
  dueDate: "tasks.dueDate",
  email: "common.email",
  language: "common.language",
  name: "common.name",
  notes: "common.notes",
  priority: "tasks.priority",
  reference: "common.reference",
  role: "common.role",
  status: "common.status",
  timeZone: "settings.organization.timeZone.title",
  title: "clauses.titleLabel",
  version: "common.version",
} as const satisfies Record<string, TranslationKey>;

const isNamedAuditField = (
  field: string,
): field is keyof typeof AUDIT_FIELD_LABELS =>
  Object.hasOwn(AUDIT_FIELD_LABELS, field);

/** The translated name of a recorded field, or null when it has none. */
export const auditFieldLabelKey = (field: string) => {
  const key = field.replaceAll(/_(.)/gu, (_, letter: string) =>
    letter.toLocaleUpperCase("en"),
  );
  return isNamedAuditField(key) ? AUDIT_FIELD_LABELS[key] : null;
};

/** A readable form of a recorded field that has no translated name. */
export const fieldLabel = (field: string) =>
  field
    .replaceAll(/([a-z0-9])([A-Z])/gu, "$1 $2")
    .replaceAll("_", " ")
    .replace(/^./u, (letter) => letter.toLocaleUpperCase());

export const projectAuditResourceLabel = ({
  action,
  resource,
  deletedLabel,
  kind,
  unavailableLabel,
}: {
  action: string;
  resource: { kind: AuditResourceType; name: string | null };
  deletedLabel: (kind: string) => string;
  kind: string;
  unavailableLabel: (kind: string) => string;
}) => {
  if (resource.name !== null) {
    return resource.name;
  }
  if (action === AUDIT_ACTION.DELETE) {
    return deletedLabel(kind);
  }
  return isAuditNamedResourceKind(resource.kind)
    ? unavailableLabel(kind)
    : kind.replace(/^./u, (letter) => letter.toLocaleUpperCase());
};
