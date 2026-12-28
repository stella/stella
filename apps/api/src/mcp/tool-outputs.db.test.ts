import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { eq } from "drizzle-orm";

import { member, organization, user } from "@/api/db/auth-schema";
import type { SafeDb } from "@/api/db/safe-db";
import { entities } from "@/api/db/schema";
import {
  createMembershipSafeDb,
  createMembershipScopedDb,
} from "@/api/db/scoped";
import type { SafeId } from "@/api/lib/branded-types";
import { toSafeId } from "@/api/lib/branded-types";
import { TOOL_OUTPUT_CONTRACT_DEGRADED_EVENT } from "@/api/lib/chat/tool-output-degrade";
import { isRecord } from "@/api/lib/type-guards";
import { recordNewOrganizationAccessState } from "@/api/lib/usage/organization-access-state";
import { MCP_ALL_RESOURCE_SCOPES } from "@/api/mcp/constants";
import { loadAccessibleMcpWorkspaces } from "@/api/mcp/context";
import { DEFAULT_MCP_TOOL_DEFINITIONS } from "@/api/mcp/static-tool-definitions";
import { TOOL_CONFIRMATION } from "@/api/mcp/tool-confirmation";
import { handleMcpToolCall, type McpToolCall } from "@/api/mcp/tools";
import { filterUsableMcpWorkspaces } from "@/api/mcp/workspace-session-scope";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { installRecordingLogger } from "@/api/tests/helpers/recording-telemetry";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import { enrolledTimeBillingSnapshot } from "@/api/tests/helpers/time-billing-enrolment";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

/**
 * Every registered MCP tool runs its real handler against a real database and
 * its output goes through the tool's advertised output contract, exactly as
 * an MCP client call does. No output fixture stands in for a handler: a field
 * a handler starts returning without a projection decision fails here: the
 * output contract would strip it and report the call degraded.
 *
 * Tools whose data lives outside the database (the search index, object
 * storage, the public corpus, upstream registries, a model provider) are
 * listed in `TOOL_COVERAGE` with the reason; the map is total over the
 * registry, so a new tool cannot land without a decision.
 */

setDefaultTimeout(120_000);

type DefaultMcpToolName = (typeof DEFAULT_MCP_TOOL_DEFINITIONS)[number]["name"];

const COVERAGE = { run: "run", excluded: "excluded" } as const;

type ToolCoverage =
  | { readonly type: typeof COVERAGE.run }
  | { readonly type: typeof COVERAGE.excluded; readonly reason: string };

const RUN = { type: COVERAGE.run } as const;

const excluded = (reason: string) =>
  ({ type: COVERAGE.excluded, reason }) as const;

const SEARCH_INDEX =
  "reads the search index, which this database does not hold";
const PUBLIC_CORPUS =
  "reads the public legal corpus (case law, legislation), not seeded here";
const UPSTREAM = "calls an upstream publisher or registry over HTTP";
const OBJECT_STORAGE = "reads or writes DOCX files in object storage";

const TOOL_COVERAGE = {
  search: excluded(SEARCH_INDEX),
  fetch: excluded(SEARCH_INDEX),
  create_organization: excluded(
    "dispatches the organizations.create HTTP capability; its output is covered by the organization creation PostgreSQL tests",
  ),
  list_matters: RUN,
  read_contact: RUN,
  read_content_across_matters: excluded(SEARCH_INDEX),
  search_across_matters: excluded(SEARCH_INDEX),
  search_case_law: excluded(PUBLIC_CORPUS),
  resolve_case_law_decision: excluded(PUBLIC_CORPUS),
  resolve_law_citation: excluded(PUBLIC_CORPUS),
  case_law_coverage: excluded(PUBLIC_CORPUS),
  read_case_law_decision: excluded(PUBLIC_CORPUS),
  verify_quote: excluded(PUBLIC_CORPUS),
  read_case_law_citations: excluded(PUBLIC_CORPUS),
  preview_case_law_results: excluded(PUBLIC_CORPUS),
  open_case_law_decision: excluded(PUBLIC_CORPUS),
  read_case_law_decision_blocks: excluded(PUBLIC_CORPUS),
  preview_cited_provision: excluded(PUBLIC_CORPUS),
  list_case_law_courts: excluded(PUBLIC_CORPUS),
  set_practice_jurisdictions: RUN,
  search_legislation: excluded(PUBLIC_CORPUS),
  read_statute: excluded(PUBLIC_CORPUS),
  search_guidance: excluded(PUBLIC_CORPUS),
  read_guidance: excluded(PUBLIC_CORPUS),
  read_statute_provisions: excluded(PUBLIC_CORPUS),
  read_provision_history: excluded(PUBLIC_CORPUS),
  search_boe_legislation: excluded(UPSTREAM),
  list_templates: RUN,
  create_template: excluded(OBJECT_STORAGE),
  configure_template_fields: excluded(OBJECT_STORAGE),
  fill_template: excluded(OBJECT_STORAGE),
  preview_template_conditions: excluded(
    "asks a model provider to decide AI conditions",
  ),
  save_filled_template: excluded(OBJECT_STORAGE),
  reformat_into_template: excluded(OBJECT_STORAGE),
  reformat_into_template_download: excluded(OBJECT_STORAGE),
  list_documents: RUN,
  read_document: RUN,
  save_document: RUN,
  delete_document: RUN,
  set_field_value: excluded(
    "a fresh matter holds only the file property, which set_field_value refuses; a text property is created through write_capability",
  ),
  list_properties: RUN,
  compare_documents: excluded(OBJECT_STORAGE),
  compare_documents_download: excluded(OBJECT_STORAGE),
  prepare_file_comparison: excluded(OBJECT_STORAGE),
  prepare_file_comparison_from_links: excluded(UPSTREAM),
  open_file_comparison: excluded(OBJECT_STORAGE),
  open_document_version_upload: excluded(OBJECT_STORAGE),
  upload_document_version: excluded(OBJECT_STORAGE),
  save_matter: RUN,
  delete_matter: excluded(
    "deletes in the root-pool owner transaction (lib/workspace-deletion.ts), which the hermetic test database does not serve",
  ),
  save_contact: RUN,
  delete_contact: RUN,
  link_matter_contact: RUN,
  list_contacts: RUN,
  save_task: RUN,
  delete_task: RUN,
  list_tasks: RUN,
  lookup_business_registry: excluded(UPSTREAM),
  check_counterparty: excluded(UPSTREAM),
  lookup_court_proceeding: excluded(UPSTREAM),
  list_clauses: RUN,
  save_clause: RUN,
  delete_clause: RUN,
  list_playbooks: RUN,
  save_playbook: RUN,
  run_document_review: excluded("starts a model-provider workflow"),
  read_document_review: excluded("requires a document review run"),
  run_playbook: excluded("starts a model-provider workflow"),
  list_reader_annotations: excluded(PUBLIC_CORPUS),
  create_reader_annotation: excluded(PUBLIC_CORPUS),
  update_reader_annotation: excluded(
    "needs an annotation, which only create_reader_annotation (public corpus) makes",
  ),
  delete_reader_annotation: excluded(
    "needs an annotation, which only create_reader_annotation (public corpus) makes",
  ),
  save_site_notes: RUN,
  read_site_notes: RUN,
  remember: excluded(
    "only a run the member approved the call for may make it; memory-recall.integration.test.ts runs it over the transport",
  ),
  suggest_changes: excluded(
    "only a run the member approved the call for may make it, and a page answers it; document-edit-tools.db.test.ts runs it over the transport",
  ),
  search_memory: excluded(
    "the default surface serves it to an agent run only; memory-recall.integration.test.ts runs it over the transport",
  ),
  search_library: excluded(
    "the default surface serves it to an agent run only; library-tools.db.test.ts runs it over the transport",
  ),
  read_library_section: excluded(
    "the default surface serves it to an agent run only; library-tools.db.test.ts runs it over the transport",
  ),
  read_file_delivery_text: excluded(
    "requires a live object in temporary storage; covered by the delivery read scaling test",
  ),
  list_time_entries: RUN,
  save_time_entry: RUN,
  delete_time_entry: RUN,
  resolve_rate: RUN,
  list_invoices: RUN,
  get_usage: RUN,
  list_audit_log: RUN,
  add_matter_member: RUN,
  remove_matter_member: RUN,
  update_organization_settings: RUN,
  mint_web_handoff: excluded(
    "requires an OAuth consent context; covered by the handoff service tests",
  ),
  prepare_feedback: RUN,
  submit_feedback: excluded("delivers the report to an external tracker"),
  list_capabilities: RUN,
  describe_capability: RUN,
  read_capability: excluded(
    "dispatches an HTTP request to the API router, which this test does not serve",
  ),
  write_capability: excluded(
    "dispatches an HTTP request to the API router, which this test does not serve",
  ),
} as const satisfies Record<DefaultMcpToolName, ToolCoverage>;

type RunToolName = {
  [TName in keyof typeof TOOL_COVERAGE]: (typeof TOOL_COVERAGE)[TName] extends {
    type: typeof COVERAGE.run;
  }
    ? TName
    : never;
}[keyof typeof TOOL_COVERAGE];

/** Ids earlier calls created, read by later ones. */
type Seeded = {
  userId: SafeId<"user">;
  additionalMemberUserId: SafeId<"user">;
  matterId?: string;
  contactId?: string;
  taskId?: string;
  timeEntryId?: string;
  clauseId?: string;
  playbookId?: string;
  documentId?: string;
};

type Capture = (payload: Record<string, unknown>, seeded: Seeded) => void;

/** One call per step, run as the caller `context` names. */
type Step = {
  readonly tool: RunToolName;
  readonly run: (
    seeded: Seeded,
    context: McpToolCall["context"],
  ) => ReturnType<typeof handleMcpToolCall>;
  readonly capture?: Capture;
};

/** A step whose arguments are typed by the tool it names. */
const stepOf = <const TName extends RunToolName, const TArgs extends object>({
  tool,
  args,
  capture,
}: {
  tool: TName;
  args: (seeded: Seeded) => McpToolCall<TName, TArgs>["args"];
  capture?: Capture;
}): Step => ({
  tool,
  run: async (seeded, context) =>
    await handleMcpToolCall<TName, TArgs>({
      mode: "advanced",
      args: args(seeded),
      context,
      toolName: tool,
    }),
  ...(capture === undefined ? {} : { capture }),
});

const required = (value: string | undefined, name: string): string => {
  if (value === undefined) {
    throw new Error(`An earlier step did not create ${name}`);
  }
  return value;
};

const idAt = (payload: Record<string, unknown>, key: string): string => {
  const value = payload[key];
  if (typeof value !== "string") {
    throw new TypeError(`Expected a string id at ${key}`);
  }
  return value;
};

const today = (): string => Temporal.Now.plainDateISO("UTC").toString();

// Ordered: creates first, reads of what they made, deletes last.
const STEPS: readonly Step[] = [
  stepOf({
    tool: "save_contact",
    args: () => ({ type: "organization", display_name: "Acme s.r.o." }),
    capture: (payload, seeded) => {
      seeded.contactId = idAt(payload, "contactId");
    },
  }),
  stepOf({
    tool: "save_matter",
    args: () => ({ name: "Lease review" }),
    capture: (payload, seeded) => {
      seeded.matterId = idAt(payload, "matterId");
    },
  }),
  stepOf({ tool: "list_matters", args: () => ({}) }),
  stepOf({
    tool: "read_contact",
    args: (s) => ({ contact_id: required(s.contactId, "contact") }),
  }),
  stepOf({ tool: "list_contacts", args: () => ({}) }),
  stepOf({
    tool: "link_matter_contact",
    args: (s) => ({
      matter_id: required(s.matterId, "matter"),
      contact_id: required(s.contactId, "contact"),
      role: "opposing_party",
    }),
  }),
  stepOf({
    tool: "save_task",
    args: (s) => ({
      matter_id: required(s.matterId, "matter"),
      name: "Draft the notice",
    }),
    capture: (payload, seeded) => {
      seeded.taskId = idAt(payload, "taskId");
    },
  }),
  stepOf({
    tool: "list_tasks",
    args: (s) => ({ matter_id: required(s.matterId, "matter") }),
  }),
  stepOf({
    tool: "save_time_entry",
    args: (s) => ({
      matter_id: required(s.matterId, "matter"),
      date_worked: today(),
      timezone_id: "UTC",
      duration_minutes: 30,
      narrative: "Reviewed the lease",
      // A billable entry needs a configured rate, which a new matter lacks.
      billable: false,
    }),
    capture: (payload, seeded) => {
      seeded.timeEntryId = idAt(payload, "timeEntryId");
    },
  }),
  stepOf({
    tool: "list_time_entries",
    args: (s) => ({ matter_id: required(s.matterId, "matter") }),
  }),
  stepOf({
    tool: "resolve_rate",
    args: (s) => ({
      matter_id: required(s.matterId, "matter"),
      user_id: s.userId,
      date: today(),
    }),
  }),
  stepOf({
    tool: "list_invoices",
    args: (s) => ({ matter_id: required(s.matterId, "matter") }),
  }),
  stepOf({ tool: "get_usage", args: () => ({}) }),
  stepOf({
    tool: "save_clause",
    args: () => ({
      title: "Governing law",
      body: [{ text: "Czech law governs this agreement." }],
    }),
    capture: (payload, seeded) => {
      seeded.clauseId = idAt(payload, "clauseId");
    },
  }),
  stepOf({ tool: "list_clauses", args: () => ({}) }),
  stepOf({
    tool: "save_playbook",
    args: () => ({ name: "Lease playbook" }),
    capture: (payload, seeded) => {
      seeded.playbookId = idAt(payload, "playbookId");
    },
  }),
  stepOf({ tool: "list_playbooks", args: () => ({}) }),
  stepOf({
    tool: "save_document",
    args: (s) => ({ matter_id: required(s.matterId, "matter"), name: "Lease" }),
    capture: (payload, seeded) => {
      seeded.documentId = idAt(payload, "entityId");
    },
  }),
  stepOf({
    tool: "list_documents",
    args: (s) => ({ matter_id: required(s.matterId, "matter") }),
  }),
  stepOf({
    tool: "read_document",
    args: (s) => ({ document_id: required(s.documentId, "document") }),
  }),
  stepOf({
    tool: "list_properties",
    args: (s) => ({ matter_id: required(s.matterId, "matter") }),
  }),
  stepOf({ tool: "list_templates", args: () => ({}) }),
  stepOf({
    tool: "set_practice_jurisdictions",
    args: () => ({ jurisdictions: [{ country_code: "CZ", is_primary: true }] }),
  }),
  stepOf({
    tool: "add_matter_member",
    args: (s) => ({
      matter_id: required(s.matterId, "matter"),
      user_id: s.additionalMemberUserId,
    }),
  }),
  stepOf({
    tool: "remove_matter_member",
    args: (s) => ({
      matter_id: required(s.matterId, "matter"),
      user_id: s.additionalMemberUserId,
      confirm: true,
    }),
  }),
  stepOf({
    tool: "update_organization_settings",
    args: () => ({
      time_narrative_required: false,
    }),
  }),
  stepOf({
    tool: "prepare_feedback",
    args: () => ({
      kind: "bug",
      area: "matters",
      title: "Matter list",
      what_happened: "The list was empty.",
    }),
  }),
  stepOf({ tool: "list_capabilities", args: () => ({}) }),
  stepOf({
    tool: "describe_capability",
    args: () => ({ capability: "properties.create" }),
  }),
  stepOf({ tool: "list_audit_log", args: () => ({}) }),
  stepOf({
    tool: "save_site_notes",
    args: () => ({
      url: "https://research.example.org/search",
      changes: [
        {
          type: "add",
          kind: "works",
          step: "search form",
          text: "The advanced form filters by court and date.",
        },
      ],
    }),
  }),
  stepOf({
    tool: "read_site_notes",
    args: () => ({ url: "https://research.example.org/search" }),
  }),
  stepOf({
    tool: "delete_time_entry",
    args: (s) => ({
      time_entry_id: required(s.timeEntryId, "time entry"),
      confirm: true,
    }),
  }),
  stepOf({
    tool: "delete_task",
    args: (s) => ({ task_id: required(s.taskId, "task"), confirm: true }),
  }),
  stepOf({
    tool: "delete_document",
    args: (s) => ({
      document_id: required(s.documentId, "document"),
      confirm: true,
    }),
  }),
  stepOf({
    tool: "delete_clause",
    args: (s) => ({ clause_id: required(s.clauseId, "clause"), confirm: true }),
  }),
  stepOf({
    tool: "delete_contact",
    args: (s) => ({
      contact_id: required(s.contactId, "contact"),
      confirm: true,
    }),
  }),
];

let testDb: TestDatabase;

beforeAll(async () => {
  testDb = await getTestDb();
});

afterAll(async () => {
  await releaseTestDb();
});

type Caller = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
};

const createOrganization = async (): Promise<Caller> => {
  const organizationId = mintAuthProviderId<"organization">();
  const userId = mintAuthProviderId<"user">();
  await testDb
    .insert(user)
    .values({ id: userId, name: "Owner", email: `${userId}@test.local` });
  await testDb.insert(organization).values({
    id: organizationId,
    name: "Firm",
    slug: `firm-${organizationId}`,
    createdAt: new Date(),
  });
  await recordNewOrganizationAccessState(testDb, {
    organizationId,
    now: new Date(),
  });
  await testDb.insert(member).values({
    id: mintAuthProviderIdValue(),
    organizationId,
    userId,
    role: "owner",
    createdAt: new Date(),
  });
  return { organizationId, userId };
};

/** Resolved per call, as one MCP request does: matters change between steps. */
const requestContext = async ({
  organizationId,
  userId,
}: Caller): Promise<AuthorizedMcpRequestContext> => {
  const identity = { organizationId, serverValidatedWorkspaceIds: [], userId };
  const scopedDb = driverScopedDb(createMembershipScopedDb(testDb, identity));
  const safeDb = asTestRaw<SafeDb>(createMembershipSafeDb(testDb, identity));
  const usable = filterUsableMcpWorkspaces({
    accessibleWorkspaces: await loadAccessibleMcpWorkspaces({
      organizationId,
      scopedDb,
    }),
    tokenWorkspaceIds: undefined,
  });
  const workspaceIds = usable.map((workspace) => workspace.id);
  return asTestRaw<AuthorizedMcpRequestContext>({
    accessibleWorkspaceIds: workspaceIds,
    accessibleWorkspaceIdSet: new Set(workspaceIds),
    accessibleWorkspaceStatusById: new Map(
      usable.map((workspace) => [workspace.id, workspace.status]),
    ),
    accessibleWorkspaces: usable,
    grantedScopes: MCP_ALL_RESOURCE_SCOPES,
    memberRole: "owner",
    organizationId,
    recordAuditEvent: async () => undefined,
    safeDb,
    scopedDb,
    toolConfirmation: TOOL_CONFIRMATION.caller,
    userId,
    userEmail: "owner@example.test",
    // Billing tools are enrolment-gated; the owner is enrolled so every
    // runnable tool is exercised.
    featureAccessSnapshot: enrolledTimeBillingSnapshot({
      organizationId,
      userId,
    }),
  });
};

const textOf = (result: Awaited<ReturnType<typeof handleMcpToolCall>>) => {
  const item = result.content.at(0);
  return item?.type === "text" ? item.text : "";
};

test("save_document commits a folder rename and move together, including after a refusal", async () => {
  const caller = await createOrganization();
  const createdId = (
    response: Awaited<ReturnType<typeof handleMcpToolCall>>,
    key: string,
  ) => {
    if (response.isError || !isRecord(response.structuredContent)) {
      throw new TypeError(textOf(response));
    }
    return idAt(response.structuredContent, key);
  };
  const matterId = createdId(
    await handleMcpToolCall({
      context: await requestContext(caller),
      toolName: "save_matter",
      args: { name: "Lease review" },
    }),
    "matterId",
  );
  const folder = async (name: string, parentId?: string) =>
    toSafeId<"entity">(
      createdId(
        await handleMcpToolCall({
          context: await requestContext(caller),
          toolName: "save_document",
          args: {
            matter_id: matterId,
            kind: "folder",
            name,
            ...(parentId === undefined ? {} : { parent_id: parentId }),
          },
        }),
        "entityId",
      ),
    );
  const initial = { name: "Drafts", parentId: null };
  const source = await folder(initial.name);
  const child = await folder("Attachments", source);
  const destination = await folder("Archive");
  const name = "Signed";
  const move = async (parentId: string, context: AuthorizedMcpRequestContext) =>
    await handleMcpToolCall({
      context,
      toolName: "save_document",
      args: { document_id: source, name, parent_id: parentId },
    });
  const readFolder = async () =>
    await testDb
      .select({ name: entities.name, parentId: entities.parentId })
      .from(entities)
      .where(eq(entities.id, source));

  const refused = await move(child, await requestContext(caller));
  expect(refused.isError).toBe(true);
  expect(textOf(refused)).toContain(
    "Cannot move a folder into one of its descendants",
  );
  expect(await readFolder()).toEqual([initial]);

  // Fail the second mutation after the first has written, whichever runs first.
  let writes = 0;
  const interrupted = await move(destination, {
    ...(await requestContext(caller)),
    recordAuditEvent: async () => {
      writes += 1;
      if (writes === 2) {
        throw new TypeError("Audit recording interrupted");
      }
    },
  });
  expect(writes).toBe(2);
  expect(interrupted.isError).toBe(true);
  expect(await readFolder()).toEqual([initial]);

  const saved = await move(destination, await requestContext(caller));
  expect(saved.structuredContent).toEqual({ updated: true });
  expect(await readFolder()).toEqual([{ name, parentId: destination }]);
});

test("two callers who read one contact cannot overwrite each other", async () => {
  const caller = await createOrganization();
  const call = async <
    const TName extends "read_contact" | "save_contact",
    const TArgs extends object,
  >(
    toolName: TName,
    args: McpToolCall<TName, TArgs>["args"],
  ) =>
    await handleMcpToolCall<TName, TArgs>({
      mode: "advanced",
      args,
      context: await requestContext(caller),
      toolName,
    });
  const payloadOf = (result: Awaited<ReturnType<typeof call>>) => {
    if (result.isError || !isRecord(result.structuredContent)) {
      throw new Error(textOf(result));
    }
    return result.structuredContent;
  };
  const created = payloadOf(
    await call("save_contact", {
      type: "organization",
      display_name: "Opened contact",
    }),
  );
  const contact_id = idAt(created, "contactId");
  const read = payloadOf(await call("read_contact", { contact_id }));
  expect(read["updatedAt"]).toBe(created["updatedAt"]);
  const expected_updated_at = idAt(read, "updatedAt");

  payloadOf(
    await call("save_contact", {
      contact_id,
      expected_updated_at,
      display_name: "Saved first",
    }),
  );
  const refused = await call("save_contact", {
    contact_id,
    expected_updated_at,
    display_name: "Saved second",
  });
  expect(refused.isError).toBe(true);
  expect(textOf(refused)).toContain('"code":"conflict"');
  expect(textOf(refused)).toContain("read_contact");

  const after = payloadOf(await call("read_contact", { contact_id }));
  expect(after["displayName"]).toBe("Saved first");
  payloadOf(
    await call("save_contact", {
      contact_id,
      expected_updated_at: idAt(after, "updatedAt"),
      display_name: "Saved second",
    }),
  );
});

describe("every MCP tool's real output passes its output contract", () => {
  test("the coverage map and the steps agree", () => {
    const run = Object.entries(TOOL_COVERAGE)
      .filter(([, coverage]) => coverage.type === COVERAGE.run)
      .map(([name]) => name)
      .toSorted();
    expect(STEPS.map((step): string => step.tool).toSorted()).toEqual(run);
  });

  test("every registered tool has a coverage decision", () => {
    expect(
      DEFAULT_MCP_TOOL_DEFINITIONS.map((tool): string => tool.name).toSorted(),
    ).toEqual(Object.keys(TOOL_COVERAGE).toSorted());
  });

  test("a seeded organization drives each runnable tool", async () => {
    const caller = await createOrganization();
    const additionalMemberUserId = mintAuthProviderId<"user">();
    await testDb.insert(user).values({
      id: additionalMemberUserId,
      name: "Member",
      email: `${additionalMemberUserId}@example.test`,
    });
    await testDb.insert(member).values({
      id: mintAuthProviderIdValue(),
      organizationId: caller.organizationId,
      userId: additionalMemberUserId,
      role: "member",
      createdAt: new Date(),
    });
    const seeded: Seeded = { userId: caller.userId, additionalMemberUserId };
    const logs = installRecordingLogger();
    try {
      for (const step of STEPS) {
        const result = await step.run(seeded, await requestContext(caller));
        // The tool name and response text name the failing call.
        expect({ tool: step.tool, isError: result.isError === true }).toEqual({
          tool: step.tool,
          isError: false,
          ...(result.isError === true ? { response: textOf(result) } : {}),
        });
        const { structuredContent } = result;
        expect(isRecord(structuredContent)).toBe(true);
        if (step.capture !== undefined && isRecord(structuredContent)) {
          step.capture(structuredContent, seeded);
        }
      }
      // A field the handler returns that the contract does not declare is
      // stripped at the boundary and reported: the call still succeeds, so
      // only the report shows the missing projection decision.
      expect(
        logs
          .at("ERROR")
          .filter(
            ({ message }) => message === TOOL_OUTPUT_CONTRACT_DEGRADED_EVENT,
          )
          .map(({ attributes }) => attributes),
      ).toEqual([]);
    } finally {
      logs.restore();
    }
  });
});
