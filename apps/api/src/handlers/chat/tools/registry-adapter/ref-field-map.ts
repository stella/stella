import type { GenericSchema, InferInput } from "valibot";

import { MCP_CAPABILITY_EXECUTORS } from "@stll/api-contract/mcp-capability-executors";
import { mcpDeprecatedSingleReadFor } from "@stll/api-contract/mcp-deprecated-aliases";
import { MCP_LIST_IDS_INPUT } from "@stll/api-contract/mcp-list-selection";

import {
  READ_DOCUMENT_REVIEW_PROJECTION,
  START_DOCUMENT_REVIEW_PROJECTION,
} from "@/api/lib/chat/document-review-projections";
import {
  LEGAL_RESOLVE_PROJECTION,
  VERIFY_QUOTE_PROJECTION,
} from "@/api/lib/chat/legal-verification-projections";
import {
  READ_LIBRARY_SECTION_PROJECTION,
  SEARCH_LIBRARY_PROJECTION,
} from "@/api/lib/chat/library-result-projection";
import {
  REMEMBER_PROJECTION,
  SEARCH_MEMORY_PROJECTION,
} from "@/api/lib/chat/memory-result-projection";
import type {
  ChatProjectionSchema,
  RegistryRefKind,
} from "@/api/lib/chat/projection-schema";
import {
  ADD_MATTER_MEMBER_PROJECTION,
  CASE_LAW_COVERAGE_PROJECTION,
  CONFIGURE_TEMPLATE_FIELDS_PROJECTION,
  CREATE_READER_ANNOTATION_PROJECTION,
  CREATE_TEMPLATE_PROJECTION,
  DELETE_TIME_ENTRY_PROJECTION,
  DELETED_TRUE_PROJECTION,
  GET_USAGE_PROJECTION,
  LINK_MATTER_CONTACT_PROJECTION,
  LIST_CLAUSES_PROJECTION,
  LIST_CONTACTS_PROJECTION,
  LIST_DOCUMENTS_PROJECTION,
  LIST_INVOICES_PROJECTION,
  LIST_MATTERS_PROJECTION,
  LIST_PLAYBOOKS_PROJECTION,
  LIST_PROPERTIES_PROJECTION,
  LIST_READER_ANNOTATIONS_PROJECTION,
  LIST_TASKS_PROJECTION,
  LIST_TEMPLATES_PROJECTION,
  LIST_TIME_ENTRIES_PROJECTION,
  LOOKUP_BUSINESS_REGISTRY_PROJECTION,
  READ_CASE_LAW_CITATIONS_PROJECTION,
  READ_CASE_LAW_DECISION_PROJECTION,
  READ_CONTACT_PROJECTION,
  READ_CONTENT_ACROSS_MATTERS_PROJECTION,
  READ_DOCUMENT_PROJECTION,
  READ_FILE_DELIVERY_TEXT_PROJECTION,
  READ_PROVISION_HISTORY_PROJECTION,
  READ_STATUTE_PROJECTION,
  READ_STATUTE_PROVISIONS_PROJECTION,
  REFORMAT_INTO_TEMPLATE_DOWNLOAD_PROJECTION,
  REFORMAT_INTO_TEMPLATE_PROJECTION,
  REMOVE_MATTER_MEMBER_PROJECTION,
  RUN_PLAYBOOK_PROJECTION,
  SAVE_CLAUSE_PROJECTION,
  SAVE_CONTACT_PROJECTION,
  SAVE_DOCUMENT_PROJECTION,
  SAVE_MATTER_PROJECTION,
  SAVE_PLAYBOOK_PROJECTION,
  SAVE_TASK_PROJECTION,
  SAVE_TIME_ENTRY_PROJECTION,
  SEARCH_ACROSS_MATTERS_PROJECTION,
  SEARCH_BOE_LEGISLATION_PROJECTION,
  SEARCH_CASE_LAW_PROJECTION,
  SEARCH_LEGISLATION_PROJECTION,
  SET_FIELD_VALUE_PROJECTION,
  SET_PRACTICE_JURISDICTIONS_PROJECTION,
  UPDATE_ORGANIZATION_SETTINGS_PROJECTION,
  UPDATE_READER_ANNOTATION_PROJECTION,
} from "@/api/lib/chat/projections";
import {
  READ_GUIDANCE_PROJECTION,
  SEARCH_GUIDANCE_PROJECTION,
} from "@/api/lib/chat/soft-law-result-projections";
import type {
  DEFAULT_MCP_TOOL_DEFINITIONS,
  MODEL_VISIBLE_MCP_TOOL_DEFINITIONS,
  RegisteredMcpToolInput,
} from "@/api/mcp/static-tool-definitions";
import { TEMPLATE_MARKER_REFERENCE_URI } from "@/api/mcp/template-marker-reference";

/**
 * The read-only slice of the MCP registry, derived structurally from the single
 * source of truth. `DEFAULT_MCP_TOOL_DEFINITIONS` is declared `as const`, so its
 * element union carries each tool's literal `access`, and filtering by
 * `{ access: "read" }` yields exactly the read-tool name union. A newly added
 * read tool widens this union, which makes the `satisfies` on
 * `READ_TOOL_REF_FIELD_MAP` below fail typecheck until an explicit ref decision
 * is recorded for it: the same class-guard shape the anonymized projection uses.
 */
type ReadToolDefinition = Extract<
  (typeof DEFAULT_MCP_TOOL_DEFINITIONS)[number],
  { access: "read" }
>;

export type RegistryReadToolName = ReadToolDefinition["name"];

/**
 * The model-visible write slice excludes app-only tools through the canonical
 * visibility owner. A new model-visible write widens this union, which makes
 * the `satisfies` on `WRITE_TOOL_REF_FIELD_MAP` fail until an explicit ref
 * decision is recorded for it.
 */
type WriteToolDefinition = Extract<
  (typeof MODEL_VISIBLE_MCP_TOOL_DEFINITIONS)[number],
  { access: "write" }
>;

export type RegistryWriteToolName = WriteToolDefinition["name"];

/**
 * One place in a tool's input that accepts a chat ref, and the kind of id the
 * ref resolves to. `param` is a path in the syntax of `input-ref-path.ts`: a
 * top-level parameter name, or a nested path such as `positions[].sources[]`.
 */
export type InputRefParam = { kind: RegistryRefKind; param: string };

/**
 * The input refs a call to `toolName` is resolved through: the declared ones,
 * plus a list tool's earlier id input, which holds a ref of the kind its
 * `ids` holds. Dehydrating a live call and hydrating a replayed one both read
 * this, so a call made through the earlier input resolves in both directions.
 */
export const callInputRefs = (
  toolName: string,
  inputRefs: readonly InputRefParam[],
): readonly InputRefParam[] => {
  const earlierId = mcpDeprecatedSingleReadFor(toolName)?.old;
  const idsRef = inputRefs.find(
    ({ param }) => param === `${MCP_LIST_IDS_INPUT}[]`,
  );
  return earlierId === undefined || idsRef === undefined
    ? inputRefs
    : [...inputRefs, { kind: idsRef.kind, param: earlierId }];
};

/**
 * The ref-mediation contract of one chat-projected tool: the input refs to
 * dehydrate, plus the projection schema that is the single output-side
 * artifact. `projectForChat` applies the schema in one pass (strict parse,
 * strip, ref hydration, UUID invariant), so an undeclared handler field is
 * structurally unable to reach the model. Hand-written path lists are
 * deliberately unrepresentable here: there is no field to put them in, so a
 * new tool cannot reintroduce the hand-maintained mirror this map used to be.
 */
type ChatInputProjection =
  | {
      unavailableInputParams?: undefined;
      chatDescription?: string;
    }
  | {
      unavailableInputParams: readonly [string, ...string[]];
      chatDescription: string;
    };

export type RefMediationEntry = {
  /** UUID inputs that are direct handles on both MCP and chat. */
  directIds?: readonly string[];
  inputRefs: readonly InputRefParam[];
  projection: ChatProjectionSchema;
} & ChatInputProjection;

/**
 * Per-tool chat decision. `chatProjectable: false` marks a tool deliberately
 * kept off the chat surface (rationale in the entry's comment) and carries
 * nothing else: the orchestrator refuses to dispatch it, so no input refs or
 * projection can apply. `chatProjectable: true` requires the full mediation
 * contract, so a projectable entry without a projection schema cannot compile.
 */
export type RegistryRefFieldMapEntry =
  { chatProjectable: false } | ({ chatProjectable: true } & RefMediationEntry);

// Follow only declared paths through the advertised input, including
// optional fields, variant objects and arrays such as positions[].sources[].
type FieldAt<T, Key extends string> = T extends unknown
  ? Key extends keyof T
    ? NonNullable<T[Key]>
    : never
  : never;

type ArrayItem<T> = T extends readonly (infer Item)[] ? Item : never;
type RefSegment<T, Key extends string> = Key extends `${infer Name}[]`
  ? ArrayItem<FieldAt<T, Name>>
  : FieldAt<T, Key>;

type RefLeaf<T, Path extends string> = Path extends `${infer Key}.${infer Rest}`
  ? RefLeaf<RefSegment<T, Key>, Rest>
  : RefSegment<T, Path>;

type ValidRefPath<T, Path extends string> = Path extends unknown
  ? [Extract<RefLeaf<T, Path>, string>] extends [never]
    ? never
    : Path
  : never;

type CheckedRefs<Map> = {
  [Name in keyof Map]: Name extends RegistryReadToolName | RegistryWriteToolName
    ? Map[Name] extends {
        inputRefs: readonly (infer Ref extends InputRefParam)[];
      }
      ? {
          inputRefs: readonly {
            param: ValidRefPath<RegisteredMcpToolInput<Name>, Ref["param"]>;
          }[];
        }
      : unknown
    : never;
};

export type ChatProjectableToolName<TMap> = {
  [TName in keyof TMap]: TMap[TName] extends { chatProjectable: true }
    ? TName
    : never;
}[keyof TMap];

export type ProjectionDataByName<TMap, TNames extends keyof TMap> = {
  [TName in TNames]: TMap[TName] extends {
    projection: infer TProjection extends GenericSchema;
  }
    ? InferInput<TProjection>
    : never;
};

// --- Chat projection schemas -------------------------------------------------
// One artifact per projected tool: the exact shape the chat surface forwards,
// with per-field chat semantics attached (`chatRef`/`chatEntityRef`/
// `passthroughId`/`strippedField`). `projectForChat` strict-parses each
// payload against its schema (an undeclared handler field fails closed BEFORE
// it can reach the model) and applies the annotations in the same walk, so
// shape and ref decisions cannot drift. Every schema is written from the
// handler's own payload construction (`apps/api/src/mcp/*-tools.ts`), branch
// by branch; per-tool derivation tests in `projection-schema.test.ts` pin
// each schema's derived lists to the hand lists they replaced.

/**
 * Per-tool ref decision for every read tool in the MCP registry. Keyed by the
 * derived `RegistryReadToolName` union via `satisfies`, so the map is
 * exhaustive by construction: a read tool with no entry here cannot compile.
 */
export const READ_TOOL_REF_FIELD_MAP = {
  // Host reader navigation and widget data are served by MCP; chat uses its decision text read.
  preview_case_law_results: { chatProjectable: false },
  open_case_law_decision: { chatProjectable: false },
  read_case_law_decision_blocks: { chatProjectable: false },
  preview_cited_provision: { chatProjectable: false },
  list_case_law_courts: { chatProjectable: false },
  // --- OpenAI-compat shims: not projected to chat ---------------------------
  // `fetch`/`search` duplicate read_content_across_matters /
  // search_across_matters and additionally emit `url` (and `metadata`) fields
  // that embed raw workspace/entity UUIDs inside a string the ref walker cannot
  // rewrite without reparsing URLs. Chat projects the native equivalents
  // instead, so these are kept off the chat surface: the orchestrator refuses
  // the tool before any projection could run.
  fetch: { chatProjectable: false },
  search: { chatProjectable: false },

  // The feedback draft step only sanitizes text. It is served through MCP/CLI
  // and never projected into the in-app chat surface, which files feedback
  // through its own UI instead.
  prepare_feedback: { chatProjectable: false },

  // Chat reads a website's notes through its own tool beside the browser
  // tool (`browser-site-notes-tools.ts`), which carries the same name.
  read_site_notes: { chatProjectable: false },
  search_memory: {
    chatProjectable: true,
    inputRefs: [],
    projection: SEARCH_MEMORY_PROJECTION,
  },
  // A book, its editions and sections belong to no matter: their ids are
  // direct handles on both surfaces.
  search_library: {
    chatProjectable: true,
    directIds: ["edition_id"],
    inputRefs: [],
    projection: SEARCH_LIBRARY_PROJECTION,
  },
  read_library_section: {
    chatProjectable: true,
    directIds: ["section_id"],
    inputRefs: [],
    projection: READ_LIBRARY_SECTION_PROJECTION,
  },

  // --- Matters / contacts / content -----------------------------------------
  list_matters: {
    chatProjectable: true,
    inputRefs: [{ kind: "matter", param: "ids[]" }],
    projection: LIST_MATTERS_PROJECTION,
  },
  list_contacts: {
    chatProjectable: true,
    inputRefs: [],
    projection: LIST_CONTACTS_PROJECTION,
  },
  search_across_matters: {
    chatProjectable: true,
    inputRefs: [],
    projection: SEARCH_ACROSS_MATTERS_PROJECTION,
  },
  read_content_across_matters: {
    chatProjectable: true,
    inputRefs: [{ kind: "entity", param: "document_id" }],
    projection: READ_CONTENT_ACROSS_MATTERS_PROJECTION,
  },
  read_contact: {
    chatProjectable: true,
    inputRefs: [{ kind: "contact", param: "contact_id" }],
    projection: READ_CONTACT_PROJECTION,
  },

  // --- Documents / properties -----------------------------------------------
  list_documents: {
    chatProjectable: true,
    inputRefs: [
      { kind: "matter", param: "matter_id" },
      { kind: "entity", param: "parent_id" },
    ],
    projection: LIST_DOCUMENTS_PROJECTION,
  },
  compare_documents_download: { chatProjectable: false },
  read_document: {
    chatProjectable: true,
    inputRefs: [{ kind: "entity", param: "document_id" }],
    projection: READ_DOCUMENT_PROJECTION,
  },
  read_file_delivery_text: {
    chatProjectable: true,
    inputRefs: [],
    projection: READ_FILE_DELIVERY_TEXT_PROJECTION,
  },
  list_properties: {
    chatProjectable: true,
    inputRefs: [{ kind: "matter", param: "matter_id" }],
    projection: LIST_PROPERTIES_PROJECTION,
  },

  // --- Tasks -----------------------------------------------------------------
  list_tasks: {
    chatProjectable: true,
    inputRefs: [
      { kind: "matter", param: "matter_id" },
      { kind: "entity", param: "ids[]" },
    ],
    projection: LIST_TASKS_PROJECTION,
  },

  // --- Knowledge: org-scoped handles, no tenant refs ------------------------
  // Clause and playbook ids are org-scoped library handles the model passes
  // back verbatim; they are not one of the four tenant ref kinds.
  list_clauses: {
    chatProjectable: true,
    inputRefs: [],
    projection: LIST_CLAUSES_PROJECTION,
  },
  read_document_review: {
    chatProjectable: true,
    inputRefs: [
      { kind: "matter", param: "matter_id" },
      { kind: "entity", param: "document_id" },
    ],
    projection: READ_DOCUMENT_REVIEW_PROJECTION,
  },
  list_playbooks: {
    chatProjectable: true,
    inputRefs: [],
    projection: LIST_PLAYBOOKS_PROJECTION,
  },

  // --- Reader annotations: corpus document ids and org-scoped mark ids ------
  list_reader_annotations: {
    chatProjectable: true,
    inputRefs: [],
    projection: LIST_READER_ANNOTATIONS_PROJECTION,
  },

  // --- Billing: entity refs on line items, rest are billing handles ---------
  list_time_entries: {
    chatProjectable: true,
    inputRefs: [
      { kind: "matter", param: "matter_id" },
      { kind: "entity", param: "document_id" },
    ],
    projection: LIST_TIME_ENTRIES_PROJECTION,
  },
  resolve_rate: {
    // Rate visibility is restricted to billing administrators. The chat
    // prompt is request-independent, so this privileged tool must stay out of
    // both the static prompt catalog and the runtime projected surface.
    chatProjectable: false,
  },
  list_invoices: {
    chatProjectable: true,
    inputRefs: [{ kind: "matter", param: "matter_id" }],
    projection: LIST_INVOICES_PROJECTION,
  },
  get_usage: {
    chatProjectable: true,
    inputRefs: [],
    projection: GET_USAGE_PROJECTION,
  },

  // --- Public corpora: public ids, no tenant refs ---------------------------
  case_law_coverage: {
    chatProjectable: true,
    inputRefs: [],
    projection: CASE_LAW_COVERAGE_PROJECTION,
  },
  search_case_law: {
    chatProjectable: true,
    inputRefs: [],
    projection: SEARCH_CASE_LAW_PROJECTION,
  },
  resolve_case_law_decision: {
    chatProjectable: true,
    inputRefs: [],
    projection: LEGAL_RESOLVE_PROJECTION,
  },
  resolve_law_citation: {
    chatProjectable: true,
    inputRefs: [],
    projection: LEGAL_RESOLVE_PROJECTION,
  },
  verify_quote: {
    chatProjectable: true,
    inputRefs: [],
    projection: VERIFY_QUOTE_PROJECTION,
  },
  read_case_law_decision: {
    chatProjectable: true,
    inputRefs: [],
    projection: READ_CASE_LAW_DECISION_PROJECTION,
  },
  read_case_law_citations: {
    chatProjectable: true,
    inputRefs: [],
    projection: READ_CASE_LAW_CITATIONS_PROJECTION,
  },
  search_boe_legislation: {
    chatProjectable: true,
    inputRefs: [],
    projection: SEARCH_BOE_LEGISLATION_PROJECTION,
  },

  // --- stella legislation corpus: public corpus ids, no tenant refs --------
  search_legislation: {
    chatProjectable: true,
    inputRefs: [],
    projection: SEARCH_LEGISLATION_PROJECTION,
  },
  read_statute: {
    chatProjectable: true,
    inputRefs: [],
    projection: READ_STATUTE_PROJECTION,
  },
  read_statute_provisions: {
    chatProjectable: true,
    inputRefs: [],
    projection: READ_STATUTE_PROVISIONS_PROJECTION,
  },
  read_provision_history: {
    chatProjectable: true,
    inputRefs: [],
    projection: READ_PROVISION_HISTORY_PROJECTION,
  },
  search_guidance: {
    chatProjectable: true,
    inputRefs: [],
    projection: SEARCH_GUIDANCE_PROJECTION,
  },
  read_guidance: {
    chatProjectable: true,
    inputRefs: [],
    projection: READ_GUIDANCE_PROJECTION,
  },
  lookup_business_registry: {
    chatProjectable: true,
    inputRefs: [],
    projection: LOOKUP_BUSINESS_REGISTRY_PROJECTION,
  },
  // Chat screens counterparties through its own hand-written
  // `counterparty_check` tool, which runs the same shared check.
  check_counterparty: { chatProjectable: false },
  // The native chat tool uses the shared InfoSoud lookup.
  lookup_court_proceeding: { chatProjectable: false },

  // --- Templates: org-scoped template handles -------------------------------
  reformat_into_template_download: {
    chatProjectable: true,
    // `document_id` is the source document's ref; the template and version ids
    // are handles that pass through.
    inputRefs: [{ kind: "entity", param: "document_id" }],
    projection: REFORMAT_INTO_TEMPLATE_DOWNLOAD_PROJECTION,
  },
  list_templates: {
    chatProjectable: true,
    inputRefs: [],
    projection: LIST_TEMPLATES_PROJECTION,
  },

  // The chat's own template fill is a hand-written tool, and it already reports
  // what each AI-decided condition was settled on in its fill result, so
  // projecting the dry run would add a second way to ask the same question.
  preview_template_conditions: { chatProjectable: false },

  // --- Audit log: not projected to chat -------------------------------------
  // Excluded from the anonymized surface (`dynamic_tenant_payload`) for the
  // same reason it cannot be safely ref-mediated: `metadata`/`changes` are
  // free-form JSON that may embed any tenant id or tenant text under keys the
  // walker cannot enumerate, `items[].resourceId` is polymorphic (its kind
  // depends on `resource_type`), and `nextCursor` embeds the audit-log id
  // verbatim. Static field mapping cannot guarantee no tenant UUID leaks, so
  // it stays off the chat surface until a payload-shaping step handles it.
  list_audit_log: { chatProjectable: false },

  // --- Capability meta-tools: not projected to chat -------------------------
  // The generic capability surface (list/describe/invoke) is reached over the
  // MCP/CLI transport, never from chat: chat has its own curated tool set and
  // the generic path cannot prove per-capability ref safety.
  list_capabilities: { chatProjectable: false },
  describe_capability: { chatProjectable: false },
  [MCP_CAPABILITY_EXECUTORS.read]: { chatProjectable: false },
} as const satisfies Record<RegistryReadToolName, RegistryRefFieldMapEntry>;
READ_TOOL_REF_FIELD_MAP satisfies CheckedRefs<typeof READ_TOOL_REF_FIELD_MAP>;

/**
 * Per-tool ref decision for every write tool in the MCP registry. Keyed by the
 * derived `RegistryWriteToolName` union via `satisfies`, so the map is
 * exhaustive by construction: a write tool with no entry here cannot compile,
 * which is the class-guard that stops a future write tool being silently left
 * out of the chat projection.
 */
export const WRITE_TOOL_REF_FIELD_MAP = {
  // --- Matters / contacts / tasks -------------------------------------------
  save_matter: {
    chatProjectable: true,
    // `client_id` is a contact ref; other fields are plain data.
    inputRefs: [
      { kind: "matter", param: "matter_id" },
      { kind: "contact", param: "client_id" },
    ],
    projection: SAVE_MATTER_PROJECTION,
  },
  delete_matter: {
    chatProjectable: true,
    inputRefs: [{ kind: "matter", param: "matter_id" }],
    projection: DELETED_TRUE_PROJECTION,
  },
  save_contact: {
    chatProjectable: true,
    inputRefs: [{ kind: "contact", param: "contact_id" }],
    projection: SAVE_CONTACT_PROJECTION,
  },
  delete_contact: {
    chatProjectable: true,
    inputRefs: [{ kind: "contact", param: "contact_id" }],
    projection: DELETED_TRUE_PROJECTION,
  },
  save_task: {
    chatProjectable: true,
    // `task_id` and `link_entity_id` are entity refs; `matter_id` a matter ref.
    // `assignee`/`remove_assignee_user_id` are user handles and
    // `unlink_link_id` is an entity-link handle: none carry a chat ref kind, so
    // they pass through as-is.
    directIds: ["unlink_link_id"],
    inputRefs: [
      { kind: "entity", param: "task_id" },
      { kind: "matter", param: "matter_id" },
      { kind: "entity", param: "link_entity_id" },
    ],
    projection: SAVE_TASK_PROJECTION,
  },
  link_matter_contact: {
    chatProjectable: true,
    // `workspace_contact_id` is the matter-contact join-row handle, not a chat
    // ref, so it passes through as-is.
    directIds: ["matter_contact_id"],
    inputRefs: [
      { kind: "matter", param: "matter_id" },
      { kind: "contact", param: "contact_id" },
    ],
    projection: LINK_MATTER_CONTACT_PROJECTION,
  },

  // --- Documents / properties -----------------------------------------------
  save_document: {
    chatProjectable: true,
    // `document_id` and `parent_id` are entity refs; `matter_id` a matter ref.
    // `version_id` is an entity-version handle, not a chat ref: passes through.
    directIds: ["version_id"],
    inputRefs: [
      { kind: "entity", param: "document_id" },
      { kind: "matter", param: "matter_id" },
      { kind: "entity", param: "parent_id" },
    ],
    projection: SAVE_DOCUMENT_PROJECTION,
  },
  // In-app chat already owns the active-document edit/version flow, including
  // its file overlay and approval UI. The MCP App is a host transport adapter,
  // not a second in-app tool; keeping this explicit false still makes every new
  // registry write take a compile-time projection decision.
  compare_documents: { chatProjectable: false },
  upload_document_version: { chatProjectable: false },
  open_document_version_upload: { chatProjectable: false },
  // In-app comparison is the document inspector's compare panel, which owns
  // the version pickers and renders the redline in place; projecting the tool
  // would answer the same request with a second, link-only surface.
  // Chat carries its own attachments and its own file pipeline, so a chat
  // turn never needs the staged-upload detour this tool exists for.
  prepare_file_comparison: { chatProjectable: false },
  prepare_file_comparison_from_links: { chatProjectable: false },
  // The comparison panel is a host transport adapter like the upload picker.
  open_file_comparison: { chatProjectable: false },
  delete_document: {
    chatProjectable: true,
    // `version_id` is an entity-version handle: passes through.
    directIds: ["version_id"],
    inputRefs: [{ kind: "entity", param: "document_id" }],
    projection: DELETED_TRUE_PROJECTION,
  },
  delete_task: {
    chatProjectable: true,
    inputRefs: [{ kind: "entity", param: "task_id" }],
    projection: DELETED_TRUE_PROJECTION,
  },
  set_field_value: {
    chatProjectable: true,
    directIds: ["expected_field_id"],
    // The only write tool with a `property` input ref (called out in
    // `ref-mediation.ts`'s dehydration core). `content` is a plain field value.
    inputRefs: [
      { kind: "entity", param: "document_id" },
      { kind: "property", param: "property_id" },
    ],
    projection: SET_FIELD_VALUE_PROJECTION,
  },

  // --- Billing --------------------------------------------------------------
  save_time_entry: {
    chatProjectable: true,
    // `time_entry_id` is a billing handle (passes through); `timezone_id` is an
    // IANA tz string, not an id.
    directIds: ["time_entry_id"],
    inputRefs: [
      { kind: "matter", param: "matter_id" },
      { kind: "entity", param: "document_id" },
    ],
    projection: SAVE_TIME_ENTRY_PROJECTION,
  },
  delete_time_entry: {
    chatProjectable: true,
    directIds: ["time_entry_id"],
    inputRefs: [],
    projection: DELETE_TIME_ENTRY_PROJECTION,
  },

  // --- Knowledge ------------------------------------------------------------
  save_clause: {
    chatProjectable: true,
    // `clause_id` and `category_id` are org-scoped library handles, not chat
    // refs: they pass through as-is.
    directIds: ["clause_id", "category_id"],
    inputRefs: [],
    projection: SAVE_CLAUSE_PROJECTION,
  },
  save_playbook: {
    chatProjectable: true,
    // Only document sources use chat refs. Library and position ids pass through.
    directIds: [
      "playbook_id",
      "positions[].source_id",
      "positions[].tiers.ideal.clause_id",
      "remove_source_ids[]",
    ],
    inputRefs: [{ kind: "entity", param: "positions[].sources[]" }],
    projection: SAVE_PLAYBOOK_PROJECTION,
  },
  delete_clause: {
    chatProjectable: true,
    directIds: ["clause_id"],
    inputRefs: [],
    projection: DELETED_TRUE_PROJECTION,
  },
  run_document_review: {
    directIds: ["playbook_id"],
    chatProjectable: true,
    inputRefs: [
      { kind: "matter", param: "matter_id" },
      { kind: "entity", param: "document_id" },
    ],
    projection: START_DOCUMENT_REVIEW_PROJECTION,
  },
  run_playbook: {
    chatProjectable: true,
    // `playbook_id` is an org-scoped library handle: passes through.
    directIds: ["playbook_id"],
    inputRefs: [{ kind: "matter", param: "matter_id" }],
    projection: RUN_PLAYBOOK_PROJECTION,
  },

  // --- Reader annotations ---------------------------------------------------
  // `target_id` names a public corpus document and `annotation_id` an
  // org-scoped mark: neither is a tenant ref, both pass through.
  create_reader_annotation: {
    chatProjectable: true,
    directIds: ["target_id"],
    inputRefs: [],
    projection: CREATE_READER_ANNOTATION_PROJECTION,
  },
  update_reader_annotation: {
    chatProjectable: true,
    directIds: ["annotation_id"],
    inputRefs: [],
    projection: UPDATE_READER_ANNOTATION_PROJECTION,
  },
  delete_reader_annotation: {
    chatProjectable: true,
    directIds: ["annotation_id"],
    inputRefs: [],
    projection: DELETED_TRUE_PROJECTION,
  },

  // --- Organization ---------------------------------------------------------
  add_matter_member: {
    chatProjectable: true,
    inputRefs: [{ kind: "matter", param: "matter_id" }],
    projection: ADD_MATTER_MEMBER_PROJECTION,
  },
  remove_matter_member: {
    chatProjectable: true,
    inputRefs: [{ kind: "matter", param: "matter_id" }],
    projection: REMOVE_MATTER_MEMBER_PROJECTION,
  },
  update_organization_settings: {
    chatProjectable: true,
    inputRefs: [],
    projection: UPDATE_ORGANIZATION_SETTINGS_PROJECTION,
  },

  // --- Practice profile -----------------------------------------------------
  set_practice_jurisdictions: {
    chatProjectable: true,
    inputRefs: [],
    projection: SET_PRACTICE_JURISDICTIONS_PROJECTION,
  },

  // --- Templates ------------------------------------------------------------
  // `fill_template` is already served by the hand-written chat tool in
  // `createTemplateTools` (AI-fillable fields, shared with the REST fill
  // routes), so projecting it from the registry would collide on the tool name.
  // It stays off the registry write projection (`chatProjectable: false`) and
  // is instead classified `mutation` in the chat tool-policy map so the
  // existing tool still asks for approval before filling. Its input
  // `template_id` is a template handle (not a chat ref) either way.
  fill_template: { chatProjectable: false },
  save_filled_template: { chatProjectable: false },
  reformat_into_template: {
    chatProjectable: true,
    // `document_id` is the source document's ref; the template and version ids
    // are handles that pass through.
    directIds: ["version_id", "template_id"],
    inputRefs: [{ kind: "entity", param: "document_id" }],
    projection: REFORMAT_INTO_TEMPLATE_PROJECTION,
    // Chat has no download-and-upload replacement for this MCP operation.
    chatDescription:
      "Apply a house style to a stored DOCX. Save a new document beside the original, preserving its text or refusing without saving. Omit template_id for automatic matching. Ask the user how to handle tracked changes. Returns the new document and a formatting report.",
  },
  create_template: {
    chatProjectable: true,
    // The returned `templateId` is an org template handle, not a chat ref.
    directIds: ["template_id"],
    inputRefs: [],
    projection: CREATE_TEMPLATE_PROJECTION,
    // Chat can create from inline bytes, but it has no adapter for an MCP
    // host's transient file reference.
    unavailableInputParams: ["file"],
    chatDescription:
      "Create a template from inline base64 DOCX bytes. Pass name and " +
      "docx_base64; every {{marker}} in the file becomes a fillable field. " +
      "docx_base64 must carry the original bytes verbatim: never retype the " +
      "file or strip parts out to fit. Read " +
      `${TEMPLATE_MARKER_REFERENCE_URI} before authoring the DOCX. Returns ` +
      "the template id and its discovered field configuration.",
  },
  configure_template_fields: {
    chatProjectable: true,
    // `template_id` is an org template handle, not a chat ref: passes through.
    directIds: ["template_id"],
    inputRefs: [],
    projection: CONFIGURE_TEMPLATE_FIELDS_PROJECTION,
  },

  // --- Capability meta-tool: not projected to chat --------------------------
  // `write_capability` runs an arbitrary catalog capability over the MCP/CLI
  // transport; its authority is enforced per capability inside the handler, and
  // it is never dispatched from chat.
  [MCP_CAPABILITY_EXECUTORS.write]: { chatProjectable: false },

  // Sends a report out of the workspace after a human approves it. The in-app
  // chat has its own feedback UI, so the tool stays off that surface.
  submit_feedback: { chatProjectable: false },
  // Chat keeps website notes through its own tool beside the browser tool
  // (`browser-site-notes-tools.ts`), which carries the same name.
  save_site_notes: { chatProjectable: false },
  // Cloud chat registers its own, run by the page (`folio-agent-tools.ts`).
  suggest_changes: { chatProjectable: false },
  remember: {
    chatProjectable: true,
    // The `memoryId` a search returned.
    directIds: ["replaces"],
    inputRefs: [],
    projection: REMEMBER_PROJECTION,
  },
  // Organization creation authority is independent of the current chat matter.
  create_organization: { chatProjectable: false },
} as const satisfies Record<RegistryWriteToolName, RegistryRefFieldMapEntry>;
WRITE_TOOL_REF_FIELD_MAP satisfies CheckedRefs<typeof WRITE_TOOL_REF_FIELD_MAP>;
