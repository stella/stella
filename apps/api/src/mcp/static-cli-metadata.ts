import { MCP_CAPABILITY_EXECUTORS } from "@stll/api-contract/mcp-capability-executors";

import { DOCUMENT_COMPARE_REQUEST_TIMEOUT_MS } from "@/api/handlers/documents/compare";
import { DEFAULT_MCP_TOOL_DEFINITIONS } from "@/api/mcp/static-tool-definitions";
import { defineMcpCliToolAnnotations } from "@/api/mcp/tool-types";

/**
 * Canonical command-line projection for the static MCP tool surface.
 *
 * This is API-owned metadata because it describes the same first-party tools as
 * the MCP registry. The public MCP `tools/list` response deliberately does not
 * expose these command-shaping hints; the CLI build snapshot consumes them and
 * generates its downstream route map from this one source.
 */
export const DEFAULT_MCP_CLI_ANNOTATIONS = defineMcpCliToolAnnotations(
  DEFAULT_MCP_TOOL_DEFINITIONS,
  {
    mint_web_handoff: {
      command: ["web", "open"],
      excluded: true,
      scope: "read",
    },
    preview_case_law_results: {
      command: ["case-law", "preview"],
      excluded: true,
      scope: "search",
    },
    open_case_law_decision: {
      command: ["case-law", "open"],
      scope: "read",
      paginationless: true,
    },
    read_case_law_decision_blocks: {
      command: ["case-law", "reader-blocks"],
      excluded: true,
      scope: "read",
    },
    preview_cited_provision: {
      command: ["case-law", "reader-provision"],
      excluded: true,
      scope: "read",
    },
    list_case_law_courts: {
      command: ["case-law", "courts"],
      excluded: true,
      scope: "read",
    },
    search: { command: ["search"], excluded: true, scope: "search" },
    fetch: { command: ["fetch"], excluded: true, scope: "read" },

    save_matter: { command: ["matter", "save"], scope: "matters_write" },
    delete_matter: { command: ["matter", "delete"], scope: "matters_write" },
    list_matters: {
      command: ["matter", "list"],
      scope: "read",
      itemsKey: "matters",
    },
    link_matter_contact: {
      command: ["matter", "link-contact"],
      scope: "matters_write",
    },

    list_contacts: {
      command: ["contact", "list"],
      scope: "read",
      itemsKey: "items",
    },
    save_contact: { command: ["contact", "save"], scope: "matters_write" },
    delete_contact: {
      command: ["contact", "delete"],
      scope: "matters_write",
    },
    read_contact: { command: ["contact", "read"], scope: "read" },
    lookup_business_registry: {
      command: ["contact", "lookup-registry"],
      scope: "read",
    },
    lookup_court_proceeding: {
      command: ["matter", "lookup-court-proceeding"],
      scope: "read",
    },
    check_counterparty: {
      command: ["contact", "check-counterparty"],
      scope: "read",
      paginationless: true,
      // The sanctions check answers per list: a table shows the overall
      // status and the subject as screened (with the name a register gave),
      // one row per list with its edition, and every possible match with its
      // list. A register check has no `lists` and renders as one record.
      composite: {
        summary: [
          "kind",
          "status",
          "subject.type",
          "subject.name",
          "subject.value",
          "subject.country",
          "subject.identifiers",
          "subject.resolvedFrom.value",
          "subject.resolvedFrom.registry",
          "subject.dateOfBirth",
          "subject.nationalityCodes",
          "checkedAt",
          "cutoff",
        ],
        sections: [
          {
            title: "Lists",
            rows: "lists",
            columns: [
              "source",
              "issuer",
              "classification",
              "status",
              "reason",
              "totalMatches",
              "truncated",
              "editionId",
              "publishedAt",
              "verifiedAt",
              "pendingUpdate.code",
            ],
          },
          {
            title: "Possible matches",
            rows: "lists[].possibleMatches",
            columns: [
              "^.source",
              "name",
              "score",
              "sourceEntryId",
              "evidence.conflicts",
              "entityType",
              "listedOn",
              "source_url",
            ],
          },
        ],
      },
    },

    list_tasks: {
      command: ["task", "list"],
      scope: "read",
      itemsKey: "tasks",
    },
    save_task: { command: ["task", "save"], scope: "matters_write" },
    delete_task: { command: ["task", "delete"], scope: "matters_write" },

    list_documents: {
      command: ["document", "list"],
      scope: "read",
      itemsKey: "documents",
    },
    read_document: { command: ["document", "read"], scope: "read" },
    save_document: {
      command: ["document", "save"],
      scope: "documents_write",
    },
    upload_document_version: {
      command: ["document", "upload-version"],
      // This tool adapts host-provided temporary URLs/MCP Apps. The CLI's
      // hand-wired `upload --entity-id` command accepts local bytes and compiles
      // from the same generated transport contract instead of exposing the
      // host adapter as a second, unusable CLI workflow.
      excluded: true,
      scope: "documents_write",
      inputOnly: ["file"],
    },
    open_document_version_upload: {
      command: ["document", "open-version-upload"],
      // Interactive MCP App launcher; local CLI uploads use the generated
      // transport contract directly and never need an embedded host view.
      excluded: true,
      scope: "documents_write",
    },
    delete_document: {
      command: ["document", "delete"],
      scope: "documents_write",
    },
    list_properties: {
      command: ["document", "properties", "list"],
      scope: "read",
      itemsKey: "properties",
    },
    set_field_value: {
      command: ["document", "field", "set"],
      scope: "documents_write",
    },
    prepare_file_comparison: {
      command: ["document", "comparison", "prepare"],
      scope: "documents_write",
    },
    prepare_file_comparison_from_links: {
      command: ["document", "comparison", "prepare-from-links"],
      scope: "documents_write",
    },
    open_file_comparison: {
      command: ["document", "comparison", "open"],
      // Interactive MCP App launcher; the CLI reads local files itself and
      // stages them through the prepare command.
      excluded: true,
      scope: "documents_write",
    },
    read_file_delivery_text: {
      command: ["document", "read-delivery-text"],
      scope: "read",
      paginationless: true,
    },
    compare_documents: {
      command: ["document", "compare"],
      downloadable: true,
      scope: "documents_write",
      itemsKey: "results",
      // One result per target, all in the one response: there is no page to
      // follow, so the leaf takes no cursor.
      paginationless: true,
      requestTimeoutMs: DOCUMENT_COMPARE_REQUEST_TIMEOUT_MS,
    },
    compare_documents_download: {
      command: ["document", "compare-download"],
      downloadable: true,
      scope: "read",
      itemsKey: "results",
      // One result per target, all in the one response: there is no page to
      // follow, so the leaf takes no cursor.
      paginationless: true,
      requestTimeoutMs: DOCUMENT_COMPARE_REQUEST_TIMEOUT_MS,
    },

    list_clauses: {
      command: ["clause", "list"],
      scope: "read",
      itemsKey: "clauses",
    },
    save_clause: { command: ["clause", "save"], scope: "knowledge_write" },
    delete_clause: {
      command: ["clause", "delete"],
      scope: "knowledge_write",
    },
    list_playbooks: {
      command: ["playbook", "list"],
      scope: "read",
      itemsKey: "items",
    },
    save_playbook: { command: ["playbook", "save"], scope: "knowledge_write" },
    read_document_review: {
      command: ["document", "read-review"],
      scope: "read",
    },
    run_document_review: {
      command: ["document", "start-review"],
      scope: "knowledge_write",
    },
    run_playbook: { command: ["playbook", "run"], scope: "knowledge_write" },

    list_reader_annotations: {
      command: ["annotation", "list"],
      scope: "read",
      itemsKey: "annotations",
    },
    create_reader_annotation: {
      command: ["annotation", "create"],
      scope: "knowledge_write",
    },
    update_reader_annotation: {
      command: ["annotation", "update"],
      scope: "knowledge_write",
    },
    delete_reader_annotation: {
      command: ["annotation", "delete"],
      scope: "knowledge_write",
    },
    // Read before a browser step on one website: an agent's lookup that a
    // command line, which browses nothing, has no use for.
    read_site_notes: {
      command: ["site-notes", "read"],
      excluded: true,
      scope: "read",
    },
    save_site_notes: {
      command: ["site-notes", "save"],
      scope: "knowledge_write",
    },
    search_memory: {
      command: ["memory", "search"],
      excluded: true,
      scope: "chat",
    },
    // The command line reads the library through its `library` capabilities.
    search_library: {
      command: ["library", "search"],
      excluded: true,
      scope: "read",
    },
    read_library_section: {
      command: ["library", "section"],
      excluded: true,
      scope: "read",
    },
    remember: {
      command: ["memory", "remember"],
      excluded: true,
      scope: "memory_write",
    },
    suggest_changes: {
      command: ["document", "suggest-changes"],
      excluded: true,
      scope: "documents_write",
    },

    search_across_matters: {
      command: ["search", "matters"],
      scope: "search",
      itemsKey: "hits",
    },
    // A document's text belongs under the `document` group: callers looking for
    // it start from `stella document ...`, not from the search group.
    read_content_across_matters: {
      command: ["document", "content"],
      scope: "read",
      windowedText: { textPath: "text" },
    },
    search_case_law: {
      command: ["case-law", "search"],
      scope: "search",
      itemsKey: "results",
    },
    case_law_coverage: {
      command: ["case-law", "coverage"],
      scope: "read",
      itemsKey: "countries",
      paginationless: true,
    },
    resolve_case_law_decision: {
      command: ["case-law", "resolve"],
      scope: "law_read",
    },
    resolve_law_citation: {
      command: ["legislation", "resolve"],
      scope: "law_read",
    },
    // A batch read answers per entry, so the leaf renders `items`. It pages
    // by number (`--page`), not by cursor, so there is nothing to follow.
    verify_quote: {
      command: ["case-law", "verify-quote"],
      scope: "read",
      paginationless: true,
    },
    read_case_law_decision: {
      command: ["case-law", "read"],
      scope: "read",
      itemsKey: "items",
    },
    read_case_law_citations: {
      command: ["case-law", "citations"],
      scope: "read",
      itemsKey: "citations",
    },

    prepare_feedback: { command: ["feedback", "prepare"], scope: "feedback" },
    submit_feedback: { command: ["feedback", "submit"], scope: "feedback" },

    set_practice_jurisdictions: {
      command: ["organization", "set-jurisdictions"],
      scope: "onboarding",
    },

    list_templates: {
      command: ["template", "list"],
      scope: "templates",
      itemsKey: "templates",
    },
    fill_template: {
      command: ["template", "fill"],
      downloadable: true,
      scope: "templates",
    },
    preview_template_conditions: {
      command: ["template", "preview-conditions"],
      scope: "templates",
      itemsKey: "conditions",
      paginationless: true,
      inputOnly: ["values"],
    },
    reformat_into_template: {
      command: ["template", "reformat"],
      additionalScopes: ["templates", "read"],
      requestTimeoutMs: 120_000,
      scope: "documents_write",
    },
    reformat_into_template_download: {
      command: ["template", "reformat-download"],
      downloadable: true,
      additionalScopes: ["templates"],
      // The tool's own budget, with room for the response.
      requestTimeoutMs: 120_000,
      scope: "read",
    },

    save_filled_template: {
      command: ["template", "save-filled"],
      additionalScopes: ["templates"],
      // The server caps render work at five minutes. Leave 30 seconds for the
      // persistence response while retaining a finite transport deadline.
      requestTimeoutMs: 330_000,
      scope: "documents_write",
      inputOnly: ["values"],
      discriminator: {
        prop: "action",
        subcommands: {
          create_document: {
            command: "new-document",
            include: [
              "template_id",
              "matter_id",
              "idempotency_key",
              "parent_id",
              "name",
              "values",
              "completion_mode",
            ],
            required: ["template_id", "matter_id", "idempotency_key", "values"],
          },
          create_version: {
            command: "new-version",
            include: [
              "template_id",
              "matter_id",
              "idempotency_key",
              "document_id",
              "name",
              "values",
              "completion_mode",
            ],
            required: [
              "template_id",
              "matter_id",
              "document_id",
              "idempotency_key",
              "values",
            ],
          },
        },
      },
    },
    create_template: {
      command: ["template", "create"],
      scope: "templates",
      // A CLI caller cannot fill `file` (no host transport), and typing a DOCX
      // as base64 on a command line hits the OS argument limit first. `--file
      // <path>` reads the bytes and sends this same prop.
      localFileBase64Prop: "docx_base64",
    },
    configure_template_fields: {
      command: ["template", "configure-fields"],
      scope: "templates",
    },

    list_time_entries: {
      command: ["time-entry", "list"],
      scope: "read",
      itemsKey: "entries",
    },
    save_time_entry: {
      command: ["time-entry", "save"],
      scope: "billing_write",
    },
    delete_time_entry: {
      command: ["time-entry", "delete"],
      scope: "billing_write",
    },
    resolve_rate: { command: ["rate", "resolve"], scope: "read" },
    list_invoices: {
      command: ["invoice", "list"],
      scope: "read",
      itemsKey: "invoices",
    },
    get_usage: { command: ["usage", "get"], scope: "read" },

    search_legislation: {
      command: ["legislation", "search"],
      scope: "search",
      itemsKey: "results",
    },
    search_guidance: {
      command: ["guidance", "search"],
      scope: "search",
      itemsKey: "results",
    },
    // No windowedText: the attribution must stay with the text in every output.
    read_guidance: {
      command: ["guidance", "read"],
      scope: "read",
    },
    read_statute: {
      command: ["legislation", "read"],
      scope: "read",
      windowedText: { textPath: "statute.text" },
    },
    read_statute_provisions: {
      command: ["legislation", "provisions"],
      scope: "read",
      itemsKey: "items",
    },
    read_provision_history: {
      command: ["legislation", "history"],
      scope: "read",
      itemsKey: "items",
    },
    search_boe_legislation: {
      command: ["legislation", "boe-search"],
      scope: "read",
      itemsKey: "items",
    },
    list_audit_log: {
      command: ["audit-log", "list"],
      scope: "admin_read",
      itemsKey: "items",
    },
    list_capabilities: {
      command: ["capability", "list"],
      scope: "read",
      itemsKey: "items",
    },
    describe_capability: {
      command: ["capability", "describe"],
      scope: "read",
    },
    [MCP_CAPABILITY_EXECUTORS.read]: {
      command: ["capability", "read"],
      scope: "read",
    },
    [MCP_CAPABILITY_EXECUTORS.write]: {
      command: ["capability", "write"],
      scope: "read",
    },

    add_matter_member: {
      command: ["matter", "add-member"],
      scope: "matters_write",
    },
    remove_matter_member: {
      command: ["matter", "remove-member"],
      scope: "matters_write",
    },
    create_organization: {
      confirmPassthrough: true,
      command: ["organization", "create"],
      scope: "organization_create",
    },
    update_organization_settings: {
      command: ["organization", "update-settings"],
      scope: "admin_write",
    },
  },
);
