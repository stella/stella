import type { McpToolName } from "@/api/mcp/static-tool-names";

/**
 * Fixed routing cases for the tool surface: for every tool, the requests it
 * must win, the intent each one carries, and the nearest tool a client could
 * pick instead. `tool-routes.test.ts` checks the table without running a
 * model: each intent is a (verb, entity, selector) tuple that no other tool
 * shares where both are listed to the same audience, and the tool's own name
 * and description state its verb and entity. A tool without a row does not
 * compile.
 */

/** What the request asks the tool to do. */
const ROUTE_VERBS = [
  "add",
  "check",
  "compare",
  "configure",
  "create",
  "delete",
  "describe",
  "edit",
  "fetch",
  "fill",
  "get",
  "link",
  "list",
  "lookup",
  "mint",
  "open",
  "prepare",
  "preview",
  "read",
  "reformat",
  "remove",
  "resolve",
  "run",
  "save",
  "search",
  "set",
  "submit",
  "update",
  "upload",
  "verify",
  "write",
] as const;

/** What the request acts on, as the tool's name or description says it. */
const ROUTE_ENTITIES = [
  "audit log",
  "boe legislation",
  "capability",
  "case law",
  "citation",
  "clause",
  "company",
  "contact",
  "content",
  "counterparty",
  "court",
  "court proceeding",
  "decision",
  "decision block",
  "document",
  "document review",
  "document version",
  "feedback",
  "field value",
  "file comparison",
  "file delivery",
  "filled template",
  "guidance",
  "house style",
  "internal library",
  "invoice",
  "legal corpus",
  "legislation",
  "library book",
  "library section",
  "matter",
  "matter contact",
  "matter member",
  "memory",
  "organization",
  "organization setting",
  "playbook",
  "practice jurisdiction",
  "property",
  "provision",
  "provision history",
  "quote",
  "rate",
  "reader annotation",
  "site note",
  "statute",
  "statute provision",
  "task",
  "template",
  "template condition",
  "template field",
  "time entry",
  "usage",
  "web handoff",
] as const;

/** What picks the target, or what the request wants back. */
const ROUTE_SELECTORS = [
  "address",
  "anchor",
  "citation",
  "country",
  "cursor",
  "decision",
  "download",
  "duration",
  "file",
  "file number",
  "filter",
  "id",
  "identifier",
  "link",
  "matter",
  "member",
  "name",
  "none",
  "paragraph",
  "picker",
  "position",
  "property",
  "query",
  "quote",
  "register",
  "report",
  "role",
  "save",
  "status",
  "upload",
  "values",
] as const;

type ToolRoute = {
  intent: {
    verb: (typeof ROUTE_VERBS)[number];
    entity: (typeof ROUTE_ENTITIES)[number];
    selector: (typeof ROUTE_SELECTORS)[number];
  };
  /** A request this tool must win. */
  request: string;
  /** The nearest tool a client could pick for the request instead. */
  loser: McpToolName;
};

export const TOOL_ROUTES = {
  add_matter_member: [
    {
      intent: { verb: "add", entity: "matter member", selector: "member" },
      request: "Give my colleague access to the lease dispute matter.",
      loser: "remove_matter_member",
    },
  ],
  case_law_coverage: [
    {
      intent: { verb: "check", entity: "case law", selector: "country" },
      request:
        "Before I say nothing exists: which years of Slovak Supreme Court decisions do you hold?",
      loser: "search_case_law",
    },
  ],
  check_counterparty: [
    {
      intent: { verb: "check", entity: "counterparty", selector: "name" },
      request:
        "Screen the buyer against the sanctions lists and the tax arrears register before we sign.",
      loser: "lookup_business_registry",
    },
  ],
  compare_documents: [
    {
      intent: { verb: "compare", entity: "document", selector: "save" },
      request:
        "Save the redline between versions 2 and 3 straight back as a new version of the contract.",
      loser: "compare_documents_download",
    },
  ],
  compare_documents_download: [
    {
      intent: { verb: "compare", entity: "document", selector: "download" },
      request:
        "Give me a tracked-changes redline of the share purchase agreement against its previous version.",
      loser: "compare_documents",
    },
  ],
  configure_template_fields: [
    {
      intent: { verb: "configure", entity: "template field", selector: "id" },
      request:
        "In the NDA template, make governing law a choice between Czech and Slovak law.",
      loser: "fill_template",
    },
  ],
  create_organization: [
    {
      intent: { verb: "create", entity: "organization", selector: "name" },
      request: "Set up a new evaluation organization for our Brno office.",
      loser: "update_organization_settings",
    },
  ],
  create_reader_annotation: [
    {
      intent: {
        verb: "create",
        entity: "reader annotation",
        selector: "quote",
      },
      request:
        "Highlight the paragraph on the burden of proof in this decision and add my comment.",
      loser: "update_reader_annotation",
    },
  ],
  create_template: [
    {
      intent: { verb: "create", entity: "template", selector: "file" },
      request: "Turn the attached power of attorney into a reusable template.",
      loser: "save_document",
    },
  ],
  delete_clause: [
    {
      intent: { verb: "delete", entity: "clause", selector: "id" },
      request:
        "Remove the outdated limitation-of-liability clause from our library.",
      loser: "save_clause",
    },
  ],
  delete_contact: [
    {
      intent: { verb: "delete", entity: "contact", selector: "id" },
      request: "Delete the duplicate contact for the notary office.",
      loser: "save_contact",
    },
  ],
  delete_document: [
    {
      intent: { verb: "delete", entity: "document", selector: "id" },
      request: "Delete the draft memo I uploaded by mistake.",
      loser: "delete_matter",
    },
  ],
  delete_matter: [
    {
      intent: { verb: "delete", entity: "matter", selector: "id" },
      request:
        "Delete the test matter completely; nobody recorded time or invoices on it.",
      loser: "save_matter",
    },
  ],
  delete_reader_annotation: [
    {
      intent: { verb: "delete", entity: "reader annotation", selector: "id" },
      request: "Remove my highlight on section 4 of the statute.",
      loser: "update_reader_annotation",
    },
  ],
  delete_task: [
    {
      intent: { verb: "delete", entity: "task", selector: "id" },
      request: "Delete the task to file the appeal; it was created twice.",
      loser: "save_task",
    },
  ],
  delete_time_entry: [
    {
      intent: { verb: "delete", entity: "time entry", selector: "id" },
      request: "Delete yesterday's 30-minute draft entry, it was logged twice.",
      loser: "save_time_entry",
    },
  ],
  describe_capability: [
    {
      intent: { verb: "describe", entity: "capability", selector: "id" },
      request: "What input does the time-entries export capability take?",
      loser: "list_capabilities",
    },
  ],
  fetch: [
    {
      intent: { verb: "fetch", entity: "document", selector: "id" },
      request: "Open the third search result verbatim.",
      loser: "read_document",
    },
  ],
  fill_template: [
    {
      intent: { verb: "fill", entity: "template", selector: "values" },
      request:
        "Fill the NDA template for the parties in this email and show me the text.",
      loser: "save_filled_template",
    },
  ],
  get_usage: [
    {
      intent: { verb: "get", entity: "usage", selector: "none" },
      request: "How many AI credits do we have left this billing period?",
      loser: "update_organization_settings",
    },
  ],
  link_matter_contact: [
    {
      intent: { verb: "link", entity: "matter contact", selector: "role" },
      request:
        "Add the opposing counsel's firm to the matter as opposing counsel.",
      loser: "save_contact",
    },
  ],
  list_audit_log: [
    {
      intent: { verb: "list", entity: "audit log", selector: "filter" },
      request: "Who changed the billing reference on this matter yesterday?",
      loser: "list_matters",
    },
  ],
  list_capabilities: [
    {
      intent: { verb: "list", entity: "capability", selector: "query" },
      request: "Is there an operation that exports time entries to CSV?",
      loser: "describe_capability",
    },
  ],
  list_case_law_courts: [
    {
      intent: { verb: "list", entity: "court", selector: "country" },
      request: "Show the Spanish courts the decision search can filter by.",
      loser: "search_case_law",
    },
  ],
  list_clauses: [
    {
      intent: { verb: "list", entity: "clause", selector: "query" },
      request: "Which force majeure clauses are in our library?",
      loser: "search_across_matters",
    },
  ],
  list_contacts: [
    {
      intent: { verb: "list", entity: "contact", selector: "query" },
      request: "Find our contact record for the notary office.",
      loser: "read_contact",
    },
  ],
  list_documents: [
    {
      intent: { verb: "list", entity: "document", selector: "matter" },
      request: "What is in the Correspondence folder of this matter?",
      loser: "search_across_matters",
    },
  ],
  list_invoices: [
    {
      intent: { verb: "list", entity: "invoice", selector: "matter" },
      request: "Which invoices on this matter are still unpaid?",
      loser: "list_time_entries",
    },
  ],
  list_matters: [
    {
      intent: { verb: "list", entity: "matter", selector: "status" },
      request: "Which matters are active right now?",
      loser: "search_across_matters",
    },
  ],
  list_playbooks: [
    {
      intent: { verb: "list", entity: "playbook", selector: "query" },
      request: "Which review playbooks do we have for supplier contracts?",
      loser: "list_templates",
    },
  ],
  list_properties: [
    {
      intent: { verb: "list", entity: "property", selector: "matter" },
      request: "Which columns does this matter's document table have?",
      loser: "read_document",
    },
  ],
  list_reader_annotations: [
    {
      intent: {
        verb: "list",
        entity: "reader annotation",
        selector: "decision",
      },
      request: "Show the highlights my team made on this judgment.",
      loser: "read_case_law_decision",
    },
  ],
  list_tasks: [
    {
      intent: { verb: "list", entity: "task", selector: "filter" },
      request: "What tasks are due this week across my matters?",
      loser: "list_matters",
    },
  ],
  list_templates: [
    {
      intent: { verb: "list", entity: "template", selector: "query" },
      request: "Do we have a template for a residential lease?",
      loser: "list_clauses",
    },
  ],
  list_time_entries: [
    {
      intent: { verb: "list", entity: "time entry", selector: "matter" },
      request: "How many hours did we record on this matter in March?",
      loser: "list_invoices",
    },
  ],
  lookup_business_registry: [
    {
      intent: { verb: "lookup", entity: "company", selector: "register" },
      request:
        "Look up the company with this registration number in the commercial register.",
      loser: "check_counterparty",
    },
  ],
  lookup_court_proceeding: [
    {
      intent: {
        verb: "lookup",
        entity: "court proceeding",
        selector: "file number",
      },
      request:
        "What is the status of proceeding 15 C 123/2024 and when is the next hearing?",
      loser: "search_case_law",
    },
  ],
  mint_web_handoff: [
    {
      intent: { verb: "mint", entity: "web handoff", selector: "link" },
      request: "Refresh the link the user just clicked so it opens signed in.",
      loser: "open_case_law_decision",
    },
  ],
  open_case_law_decision: [
    {
      intent: { verb: "open", entity: "decision", selector: "paragraph" },
      request: "Open paragraphs 48 to 53 of this judgment for me.",
      loser: "read_case_law_decision",
    },
  ],
  open_document_version_upload: [
    {
      intent: { verb: "open", entity: "document version", selector: "picker" },
      request:
        "Let me pick the revised contract from my computer as a new version; you cannot see the file.",
      loser: "upload_document_version",
    },
  ],
  open_file_comparison: [
    {
      intent: { verb: "open", entity: "file comparison", selector: "picker" },
      request:
        "Redline these two contracts on my computer; they are not in any matter.",
      loser: "prepare_file_comparison_from_links",
    },
  ],
  prepare_feedback: [
    {
      intent: { verb: "prepare", entity: "feedback", selector: "report" },
      request:
        "Report to the stella maintainers that the invoice export drops VAT lines.",
      loser: "submit_feedback",
    },
  ],
  prepare_file_comparison: [
    {
      intent: {
        verb: "prepare",
        entity: "file comparison",
        selector: "upload",
      },
      request:
        "From my script, reserve upload slots to redline two local .docx files.",
      loser: "open_file_comparison",
    },
  ],
  prepare_file_comparison_from_links: [
    {
      intent: { verb: "prepare", entity: "file comparison", selector: "link" },
      request: "Redline the two contract drafts at these HTTPS links.",
      loser: "prepare_file_comparison",
    },
  ],
  preview_case_law_results: [
    {
      intent: { verb: "preview", entity: "case law", selector: "id" },
      request: "Show the decisions we found together, grouped by question.",
      loser: "search_case_law",
    },
  ],
  preview_cited_provision: [
    {
      intent: { verb: "preview", entity: "provision", selector: "anchor" },
      request: "Show the provision this decision cites, as it read then.",
      loser: "read_statute_provisions",
    },
  ],
  preview_template_conditions: [
    {
      intent: {
        verb: "preview",
        entity: "template condition",
        selector: "values",
      },
      request:
        "Before filling, which optional clauses would these answers switch on?",
      loser: "fill_template",
    },
  ],
  read_capability: [
    {
      intent: { verb: "read", entity: "capability", selector: "id" },
      request: "Run the read-only time-entries report capability for March.",
      loser: "write_capability",
    },
  ],
  read_case_law_citations: [
    {
      intent: { verb: "read", entity: "citation", selector: "decision" },
      request:
        "Which later decisions cite this judgment, and do any distinguish it?",
      loser: "read_case_law_decision",
    },
  ],
  read_case_law_decision: [
    {
      intent: { verb: "read", entity: "decision", selector: "id" },
      request: "Read me the full reasoning of this decision.",
      loser: "open_case_law_decision",
    },
  ],
  read_case_law_decision_blocks: [
    {
      intent: { verb: "read", entity: "decision block", selector: "cursor" },
      request: "Render the next page of this decision's blocks in the reader.",
      loser: "read_case_law_decision",
    },
  ],
  read_contact: [
    {
      intent: { verb: "read", entity: "contact", selector: "id" },
      request:
        "Show me the address and phone number on the client's contact record.",
      loser: "list_contacts",
    },
  ],
  read_content_across_matters: [
    {
      intent: { verb: "read", entity: "content", selector: "id" },
      request: "Read the text of the lease agreement that search found.",
      loser: "read_document",
    },
  ],
  read_document: [
    {
      intent: { verb: "read", entity: "document", selector: "id" },
      request:
        "What are the property values and the current version of this document?",
      loser: "read_content_across_matters",
    },
  ],
  read_file_delivery_text: [
    {
      intent: { verb: "read", entity: "file delivery", selector: "download" },
      request: "Read the next page of the redline you just produced.",
      loser: "compare_documents_download",
    },
  ],
  read_guidance: [
    {
      intent: { verb: "read", entity: "guidance", selector: "id" },
      request: "Read the data-protection authority's opinion you just found.",
      loser: "search_guidance",
    },
  ],
  read_library_section: [
    {
      intent: { verb: "read", entity: "library section", selector: "id" },
      request: "Read the chapter on penalties you found in our commentary.",
      loser: "read_document",
    },
  ],
  read_provision_history: [
    {
      intent: { verb: "read", entity: "provision history", selector: "anchor" },
      request: "How did section 2 of the act read in each earlier version?",
      loser: "read_statute_provisions",
    },
  ],
  read_site_notes: [
    {
      intent: { verb: "read", entity: "site note", selector: "address" },
      request:
        "Before searching the land registry site, what did we learn about its forms?",
      loser: "save_site_notes",
    },
  ],
  read_statute: [
    {
      intent: { verb: "read", entity: "statute", selector: "id" },
      request: "Show me the outline of the Civil Code as in force today.",
      loser: "read_statute_provisions",
    },
  ],
  read_statute_provisions: [
    {
      intent: { verb: "read", entity: "statute provision", selector: "anchor" },
      request: "Quote sections 1729 and 1730 of the Civil Code.",
      loser: "read_statute",
    },
  ],
  reformat_into_template: [
    {
      intent: { verb: "reformat", entity: "house style", selector: "save" },
      request:
        "In one call, put this stored contract into our house style and save it beside the original.",
      loser: "reformat_into_template_download",
    },
  ],
  reformat_into_template_download: [
    {
      intent: { verb: "reformat", entity: "house style", selector: "download" },
      request:
        "Give me this contract in our house style as a download; do not save it.",
      loser: "reformat_into_template",
    },
  ],
  remove_matter_member: [
    {
      intent: { verb: "remove", entity: "matter member", selector: "member" },
      request: "The trainee left; take away her access to the merger matter.",
      loser: "add_matter_member",
    },
  ],
  resolve_case_law_decision: [
    {
      intent: { verb: "resolve", entity: "decision", selector: "identifier" },
      request: "Find decision 21 Cdo 1234/2019 of the Supreme Court.",
      loser: "search_case_law",
    },
  ],
  resolve_law_citation: [
    {
      intent: { verb: "resolve", entity: "citation", selector: "citation" },
      request: "What does § 2048 of Act No. 89/2012 Coll. say?",
      loser: "search_legislation",
    },
  ],
  resolve_rate: [
    {
      intent: { verb: "resolve", entity: "rate", selector: "matter" },
      request:
        "Which hourly rate applies to my work on this matter on 3 March?",
      loser: "list_time_entries",
    },
  ],
  run_document_review: [
    {
      intent: { verb: "run", entity: "document review", selector: "file" },
      request: "Review this contract against our usual terms.",
      loser: "run_playbook",
    },
  ],
  read_document_review: [
    {
      intent: { verb: "read", entity: "document review", selector: "report" },
      request: "What did the review of this contract find?",
      loser: "read_document",
    },
  ],
  run_playbook: [
    {
      intent: { verb: "run", entity: "playbook", selector: "matter" },
      request:
        "Review all supplier contracts in this matter against our procurement playbook.",
      loser: "save_playbook",
    },
  ],
  save_clause: [
    {
      intent: { verb: "save", entity: "clause", selector: "values" },
      request: "Add this indemnity wording to our clause library.",
      loser: "save_document",
    },
  ],
  save_contact: [
    {
      intent: { verb: "save", entity: "contact", selector: "id" },
      request: "Update the client's billing email address.",
      loser: "link_matter_contact",
    },
  ],
  save_document: [
    {
      intent: { verb: "save", entity: "document", selector: "name" },
      request: "Create a folder named Correspondence in this matter.",
      loser: "save_matter",
    },
    {
      intent: { verb: "save", entity: "document", selector: "download" },
      request: "File the redline you just produced into the matter.",
      loser: "upload_document_version",
    },
  ],
  save_filled_template: [
    {
      intent: { verb: "save", entity: "filled template", selector: "values" },
      request:
        "In one call, fill the NDA for these parties and save the DOCX into the matter.",
      loser: "fill_template",
    },
  ],
  save_matter: [
    {
      intent: { verb: "save", entity: "matter", selector: "name" },
      request: "Open a new matter for the warehouse lease.",
      loser: "save_document",
    },
    {
      intent: { verb: "save", entity: "matter", selector: "status" },
      request: "Archive the closed lease matter; keep its billing history.",
      loser: "delete_matter",
    },
  ],
  save_playbook: [
    {
      intent: { verb: "save", entity: "playbook", selector: "position" },
      request: "Add a position on liability caps to our procurement playbook.",
      loser: "run_playbook",
    },
  ],
  save_site_notes: [
    {
      intent: { verb: "save", entity: "site note", selector: "address" },
      request:
        "Remember that the land registry search needs the cadastral area first.",
      loser: "read_site_notes",
    },
  ],
  save_task: [
    {
      intent: { verb: "save", entity: "task", selector: "matter" },
      request:
        "Create a task to file the appeal by 30 June and assign it to me.",
      loser: "save_time_entry",
    },
  ],
  save_time_entry: [
    {
      intent: { verb: "save", entity: "time entry", selector: "duration" },
      request: "Log 45 minutes on this matter for drafting the reply.",
      loser: "save_task",
    },
  ],
  search: [
    {
      intent: { verb: "search", entity: "legal corpus", selector: "query" },
      request: "Search our matters and the case law on unfair dismissal.",
      loser: "search_across_matters",
    },
  ],
  search_across_matters: [
    {
      intent: { verb: "search", entity: "matter", selector: "query" },
      request: "Which of our matters mention the Brno warehouse?",
      loser: "search",
    },
  ],
  search_boe_legislation: [
    {
      intent: { verb: "search", entity: "boe legislation", selector: "query" },
      request:
        "Find the Spanish consolidated law on horizontal property in the BOE.",
      loser: "search_legislation",
    },
  ],
  search_case_law: [
    {
      intent: { verb: "search", entity: "case law", selector: "query" },
      request: "Find decisions on liability for defective construction work.",
      loser: "search_guidance",
    },
  ],
  remember: [
    {
      intent: { verb: "save", entity: "memory", selector: "none" },
      request: "Remember that I want memos to open with a short conclusion.",
      loser: "search_memory",
    },
  ],
  suggest_changes: [
    {
      intent: { verb: "edit", entity: "document", selector: "none" },
      request: "Change the notice period in the contract I have open.",
      loser: "save_document",
    },
  ],
  search_memory: [
    {
      intent: { verb: "search", entity: "memory", selector: "query" },
      request: "What do you remember about how I like memos formatted?",
      loser: "search_across_matters",
    },
  ],
  search_library: [
    {
      intent: { verb: "search", entity: "library book", selector: "query" },
      request: "What do the commentaries in our library say about penalties?",
      loser: "search_across_matters",
    },
  ],
  search_guidance: [
    {
      intent: { verb: "search", entity: "guidance", selector: "query" },
      request:
        "What does the data-protection authority say about camera systems at work?",
      loser: "search_case_law",
    },
  ],
  search_legislation: [
    {
      intent: { verb: "search", entity: "legislation", selector: "query" },
      request: "Which Slovak statutes regulate short-term rentals?",
      loser: "search",
    },
  ],
  set_field_value: [
    {
      intent: { verb: "set", entity: "field value", selector: "property" },
      request: "Set the contract value of this document to 250,000 CZK.",
      loser: "save_document",
    },
  ],
  set_practice_jurisdictions: [
    {
      intent: {
        verb: "set",
        entity: "practice jurisdiction",
        selector: "country",
      },
      request: "We practise in Czechia and Slovakia, with Czechia first.",
      loser: "update_organization_settings",
    },
  ],
  submit_feedback: [
    {
      intent: { verb: "submit", entity: "feedback", selector: "report" },
      request: "Yes, send the report you showed me to the maintainers.",
      loser: "prepare_feedback",
    },
  ],
  update_organization_settings: [
    {
      intent: {
        verb: "update",
        entity: "organization setting",
        selector: "values",
      },
      request: "Number new matters as YYYY-NNNN with four digits.",
      loser: "set_practice_jurisdictions",
    },
  ],
  update_reader_annotation: [
    {
      intent: { verb: "update", entity: "reader annotation", selector: "id" },
      request: "Share my comment on this decision with the team.",
      loser: "delete_reader_annotation",
    },
  ],
  upload_document_version: [
    {
      intent: { verb: "upload", entity: "document version", selector: "file" },
      request:
        "Upload the attached revised contract as a new version of the lease.",
      loser: "open_document_version_upload",
    },
  ],
  verify_quote: [
    {
      intent: { verb: "verify", entity: "quote", selector: "decision" },
      request:
        "Does this judgment really say 'the burden of proof lies with the employer'?",
      loser: "read_case_law_decision",
    },
  ],
  write_capability: [
    {
      intent: { verb: "write", entity: "capability", selector: "id" },
      request: "Run the capability that recalculates the matter's budget.",
      loser: "read_capability",
    },
  ],
} as const satisfies Record<McpToolName, readonly [ToolRoute, ...ToolRoute[]]>;
