/**
 * Adversarial runtime isolation suite for the MCP tool surface
 * (`handleMcpToolCall`) running against a real PGlite database.
 *
 * Complements HTTP `cross-tenant-handlers.test.ts` and single-tenant
 * `tool-outputs.db.test.ts` by driving the production MCP request context
 * (`buildMcpSecurityPrincipal` -> `resolveMemberAuthorization`,
 * `createMcpOperationDatabases`, `loadAccessibleMcpWorkspaces`,
 * `filterUsableMcpWorkspaces`) across nine
 * adversarial boundaries:
 *
 * 1. Cross-tenant (Org A owner -> Org B resources across all DB-backed tools)
 * 2. Intra-org ethical wall (Org A member -> unassigned restricted matter,
 *    including a multi-matter client invoice spanning accessible + restricted
 *    matters, plus cross-member time-entry privacy)
 * 3. Token-scoped workspace narrowing (`tokenWorkspaceIds` pinning an owner)
 * 4. Archived matter write freeze (reads allowed, every mutation rejected)
 * 5. External collaborator role boundary + entity-kind / matter-pairing guards
 * 6. Saved memories (another organization, colleague, matter or chat, and a
 *    call without a chat)
 * 7. Memories a run saves (another organization, colleague or matter)
 * 8. Live revocation after matter-assignment removal
 * 9. The organization's library books (another organization, a key without the
 *    permission, and a run bound to another organization)
 * 10. Changes a run suggests to the document open beside its chat (another
 *    organization, matter or member, and an archived matter)
 */

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  onTestFinished,
  setDefaultTimeout,
  test,
} from "bun:test";
import { and, eq, inArray } from "drizzle-orm";
import * as v from "valibot";

import type { ChatLocalRunDocument } from "@stll/api-contract/chat-local-run-document-call";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { sha256Hex } from "@stll/sha256/bun";
import { createTestState } from "@stll/test-state";

import { member, organization, user } from "@/api/db/auth-schema";
import { safeDbFromScoped } from "@/api/db/safe-db";
import {
  aiMemories,
  contacts,
  desktopRunnerDocumentCalls,
  desktopRunnerRuns,
  entities,
  entityVersions,
  fields,
  fileComparisonUploads,
  INVOICE_STATUS,
  invoiceLines,
  invoices,
  libraryWorks,
  properties,
  timeEntries,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { env } from "@/api/env";
import { envBase } from "@/api/env-base";
import type { SafeId, SafeIdType } from "@/api/lib/branded-types";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import { describeFileDelivery } from "@/api/lib/file-delivery/delivery";
import type { MemberRole } from "@/api/lib/member-roles";
import { cents } from "@/api/lib/money";
import { isRecord } from "@/api/lib/type-guards";
import { fileComparisonObjectKey } from "@/api/lib/uploads/file-comparison/uploads";
import { recordNewOrganizationAccessState } from "@/api/lib/usage/organization-access-state";
import { agentRunScopes } from "@/api/mcp/agent-run-token";
import { extractMcpSession } from "@/api/mcp/auth";
import { AGENT_RUN_TOKEN_PURPOSE } from "@/api/mcp/constants";
import type { McpMode } from "@/api/mcp/constants";
import type { McpRequestResources } from "@/api/mcp/context";
import {
  handleMcpToolCall,
  type McpCallToolName,
  type McpToolCall,
} from "@/api/mcp/tools";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import {
  approveRunCall,
  seedChatRun,
  seedComputer,
} from "@/api/tests/helpers/chat-run-fixture";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { seedLibraryBook } from "@/api/tests/helpers/library-book";
import { minimalDocx } from "@/api/tests/helpers/minimal-docx";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import { enrolTimeBilling } from "@/api/tests/helpers/time-billing-enrolment";
import { buildMcpSecurityPrincipal } from "@/api/tests/security/principal";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// timeout: PGlite database bootstrap and multi-tenant MCP fixture seeding
setDefaultTimeout(60_000);

const FIXED_CREATED_AT = new Date("2026-06-15T10:00:00.000Z");
const FIXED_WORK_DATE = "2026-11-20";
const FIXED_INVOICE_DATE = "2026-10-01";
const SITE_NOTE_URL = "https://research.example.org/search";
const DELIVERY_FIXTURE_EXPIRY = "2099-01-01T00:00:00.000Z";

type Actor = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  role: MemberRole;
  email: string;
};

type Fixture = {
  orgA: SafeId<"organization">;
  orgB: SafeId<"organization">;
  ownerA: Actor;
  memberA: Actor;
  collabA: Actor;
  ownerB: Actor;
  matterA_accessible: SafeId<"workspace">;
  matterA_restricted: SafeId<"workspace">;
  matterA_archived: SafeId<"workspace">;
  matterB: SafeId<"workspace">;
  docA1: SafeId<"entity">;
  docA_secret: SafeId<"entity">;
  docA_arch: SafeId<"entity">;
  docB: SafeId<"entity">;
  taskA1: SafeId<"entity">;
  taskA_secret: SafeId<"entity">;
  taskA_arch: SafeId<"entity">;
  taskB: SafeId<"entity">;
  propA1: SafeId<"property">;
  propA_secret: SafeId<"property">;
  propA_arch: SafeId<"property">;
  propB: SafeId<"property">;
  contactA: SafeId<"contact">;
  contactB: SafeId<"contact">;
  clauseA: SafeId<"clause">;
  clauseB: SafeId<"clause">;
  playbookA: SafeId<"playbook">;
  playbookB: SafeId<"playbook">;
  timeEntryA1_owner: SafeId<"timeEntry">;
  timeEntryA1_member: SafeId<"timeEntry">;
  timeEntryA_secret: SafeId<"timeEntry">;
  timeEntryA_arch: SafeId<"timeEntry">;
  timeEntryB: SafeId<"timeEntry">;
  invoiceA_secret: SafeId<"invoice">;
  invoiceA_spanning: SafeId<"invoice">;
  invoiceB: SafeId<"invoice">;
};

const testState = createTestState({ file: import.meta.path, config: env });

let testDb: TestDatabase;
let fx: Fixture;

const textOf = (result: Awaited<ReturnType<typeof handleMcpToolCall>>) => {
  const item = result.content.at(0);
  return item?.type === "text" ? item.text : "";
};

const requireSeeded = (
  result: Awaited<ReturnType<typeof handleMcpToolCall>>,
) => {
  if (result.isError === true) {
    throw new TypeError(`Expected success, got error: ${textOf(result)}`);
  }
};

const safeIdFromStructured = <T extends SafeIdType>(
  result: Awaited<ReturnType<typeof handleMcpToolCall>>,
  key: string,
): SafeId<T> => {
  requireSeeded(result);
  const structured = result.structuredContent;
  if (!isRecord(structured) || typeof structured[key] !== "string") {
    throw new TypeError(`Missing string key "${key}" in structuredContent`);
  }
  return toSafeId<T>(structured[key]);
};

const buildContext = async (
  actor: Actor,
  options?: {
    tokenWorkspaceIds?: readonly SafeId<"workspace">[];
  },
) =>
  await buildMcpSecurityPrincipal({
    db: testDb,
    organizationId: actor.organizationId,
    userId: actor.userId,
    ...(options?.tokenWorkspaceIds === undefined
      ? {}
      : { tokenWorkspaceIds: options.tokenWorkspaceIds }),
  });

/** The context of a request whose token carries these claims. */
const buildTokenContext = async (
  claims: Parameters<typeof extractMcpSession>[0],
) => {
  const session = extractMcpSession(claims).unwrap();
  return await buildMcpSecurityPrincipal({
    credential: session.credential,
    db: testDb,
    grantedScopes: session.scopes,
    organizationId: toSafeId<"organization">(session.organizationId),
    tokenWorkspaceIds: session.workspaceIds?.map((id) =>
      toSafeId<"workspace">(id),
    ),
    userId: toSafeId<"user">(session.userId),
  });
};

type CallOptions = {
  tokenWorkspaceIds?: readonly SafeId<"workspace">[];
};

const callTool = async <
  const TName extends McpCallToolName,
  const TArgs extends object,
>(
  actor: Actor,
  toolName: TName,
  args: McpToolCall<TName, TArgs>["args"],
  options?: CallOptions,
) =>
  await handleMcpToolCall<TName, TArgs>({
    mode: "advanced",
    toolName,
    args,
    context: await buildContext(actor, options),
  });

/** One call a table case makes, by whichever actor the case runs it as. */
type ToolRun = (
  actor: Actor,
  options?: CallOptions,
) => ReturnType<typeof handleMcpToolCall>;

/** A table case's call, its arguments typed by the tool it names. */
const toolRun =
  <const TName extends McpCallToolName, const TArgs extends object>(
    toolName: TName,
    args: McpToolCall<TName, TArgs>["args"],
  ): ToolRun =>
  async (actor, options) =>
    await callTool<TName, TArgs>(actor, toolName, args, options);

const expectAllowed = (
  result: Awaited<ReturnType<typeof handleMcpToolCall>>,
  label: string,
) => {
  expect({ label, isError: result.isError === true }).toEqual({
    label,
    isError: false,
  });
};

const expectDenied = (
  result: Awaited<ReturnType<typeof handleMcpToolCall>>,
  label: string,
) => {
  expect({ label, isError: result.isError === true }).toEqual({
    label,
    isError: true,
  });
};

const createOrgAndOwner = async (
  firmName: string,
): Promise<{ organizationId: SafeId<"organization">; owner: Actor }> => {
  const organizationId = mintAuthProviderId<"organization">();
  const userId = mintAuthProviderId<"user">();
  const email = `${userId}@test.local`;
  await testDb
    .insert(user)
    .values({ id: userId, name: `${firmName} Owner`, email });
  await testDb.insert(organization).values({
    id: organizationId,
    name: firmName,
    slug: `firm-${organizationId}`,
    createdAt: FIXED_CREATED_AT,
  });
  await recordNewOrganizationAccessState(testDb, {
    organizationId,
    now: FIXED_CREATED_AT,
  });
  await testDb.insert(member).values({
    id: mintAuthProviderIdValue(),
    organizationId,
    userId,
    role: "owner",
    createdAt: FIXED_CREATED_AT,
  });
  return {
    organizationId,
    owner: { organizationId, userId, role: "owner", email },
  };
};

const addOrgMember = async (
  organizationId: SafeId<"organization">,
  name: string,
  role: MemberRole,
): Promise<Actor> => {
  const userId = mintAuthProviderId<"user">();
  const email = `${userId}@test.local`;
  await testDb.insert(user).values({ id: userId, name, email });
  await testDb.insert(member).values({
    id: mintAuthProviderIdValue(),
    organizationId,
    userId,
    role,
    createdAt: FIXED_CREATED_AT,
  });
  return { organizationId, userId, role, email };
};

const seedTextProperty = async (
  workspaceId: SafeId<"workspace">,
  name: string,
): Promise<SafeId<"property">> => {
  const id = createSafeId<"property">();
  await testDb.insert(properties).values({
    id,
    workspaceId,
    name,
    status: "fresh",
    content: { version: 1, type: "text" },
    tool: { version: 1, type: "manual-input" },
  });
  return id;
};

const seedTimeEntry = async (params: {
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  userId: SafeId<"user">;
  narrative: string;
}): Promise<SafeId<"timeEntry">> => {
  const id = createSafeId<"timeEntry">();
  await testDb.insert(timeEntries).values({
    id,
    organizationId: params.organizationId,
    workspaceId: params.workspaceId,
    userId: params.userId,
    dateWorked: FIXED_WORK_DATE,
    timezoneId: "UTC",
    durationMinutes: 45,
    billedMinutes: 45,
    rateAtEntry: cents(0),
    currency: "EUR",
    narrative: params.narrative,
    billable: false,
  });
  return id;
};

testState.beforeAll(async () => {
  testDb = await getTestDb();

  const firmA = await createOrgAndOwner("Firm Alpha");
  const firmB = await createOrgAndOwner("Firm Beta");

  const memberA = await addOrgMember(
    firmA.organizationId,
    "Alpha Associate",
    "member",
  );
  const collabA = await addOrgMember(
    firmA.organizationId,
    "Alpha External",
    "external",
  );

  // Enrol principals in time-billing in Postgres so resolveMemberAuthorization
  // -> featureAccessSnapshotFromAuthorization reflects real DB state.
  await enrolTimeBilling(testDb, [firmA.owner, firmB.owner, memberA, collabA]);

  // Contacts in both orgs
  const contactA = safeIdFromStructured<"contact">(
    await callTool(firmA.owner, "save_contact", {
      type: "organization",
      display_name: "Alpha Client s.r.o.",
    }),
    "contactId",
  );
  const contactB = safeIdFromStructured<"contact">(
    await callTool(firmB.owner, "save_contact", {
      type: "organization",
      display_name: "Beta Secret Client s.r.o.",
    }),
    "contactId",
  );

  // Matters:
  // - matterA_accessible: active, memberA & collabA assigned
  // - matterA_restricted: active, admins_and_assigned (NOT assigned to memberA/collabA)
  // - matterA_archived: archived, memberA assigned
  // - matterB: active in Firm Beta
  const matterA_accessible = safeIdFromStructured<"workspace">(
    await callTool(firmA.owner, "save_matter", {
      name: "Alpha Shared Deal",
      client_id: contactA,
      visibility: "admins_and_assigned",
    }),
    "matterId",
  );
  const matterA_restricted = safeIdFromStructured<"workspace">(
    await callTool(firmA.owner, "save_matter", {
      name: "Alpha Confidential M&A",
      client_id: contactA,
      visibility: "admins_and_assigned",
    }),
    "matterId",
  );
  const matterA_archived = safeIdFromStructured<"workspace">(
    await callTool(firmA.owner, "save_matter", {
      name: "Alpha Closed Litigation",
      visibility: "admins_and_assigned",
    }),
    "matterId",
  );
  const matterB = safeIdFromStructured<"workspace">(
    await callTool(firmB.owner, "save_matter", {
      name: "Beta Privileged Matter",
      visibility: "admins_and_assigned",
    }),
    "matterId",
  );

  // Assign memberA to matterA_accessible and matterA_archived; collabA to matterA_accessible
  await testDb.insert(workspaceMembers).values([
    { workspaceId: matterA_accessible, userId: memberA.userId },
    { workspaceId: matterA_archived, userId: memberA.userId },
    { workspaceId: matterA_accessible, userId: collabA.userId },
  ]);

  // Seed documents, tasks, text properties across all 4 matters (before archiving matterA_archived)
  const docA1 = safeIdFromStructured<"entity">(
    await callTool(firmA.owner, "save_document", {
      matter_id: matterA_accessible,
      name: "Alpha Shared Memo",
    }),
    "entityId",
  );
  const docA_secret = safeIdFromStructured<"entity">(
    await callTool(firmA.owner, "save_document", {
      matter_id: matterA_restricted,
      name: "Alpha Secret Term Sheet",
    }),
    "entityId",
  );
  const docA_arch = safeIdFromStructured<"entity">(
    await callTool(firmA.owner, "save_document", {
      matter_id: matterA_archived,
      name: "Alpha Archived Judgment",
    }),
    "entityId",
  );
  const docB = safeIdFromStructured<"entity">(
    await callTool(firmB.owner, "save_document", {
      matter_id: matterB,
      name: "Beta Confidential Brief",
    }),
    "entityId",
  );

  const taskA1 = safeIdFromStructured<"entity">(
    await callTool(firmA.owner, "save_task", {
      matter_id: matterA_accessible,
      name: "Review shared NDA",
    }),
    "taskId",
  );
  const taskA_secret = safeIdFromStructured<"entity">(
    await callTool(firmA.owner, "save_task", {
      matter_id: matterA_restricted,
      name: "Finalize secret merger closing",
    }),
    "taskId",
  );
  const taskA_arch = safeIdFromStructured<"entity">(
    await callTool(firmA.owner, "save_task", {
      matter_id: matterA_archived,
      name: "Archive court bundle",
    }),
    "taskId",
  );
  const taskB = safeIdFromStructured<"entity">(
    await callTool(firmB.owner, "save_task", {
      matter_id: matterB,
      name: "Beta privileged strategy call",
    }),
    "taskId",
  );

  const propA1 = await seedTextProperty(matterA_accessible, "Status Note");
  const propA_secret = await seedTextProperty(
    matterA_restricted,
    "Secret Risk",
  );
  const propA_arch = await seedTextProperty(matterA_archived, "Archive Note");
  const propB = await seedTextProperty(matterB, "Beta Risk");

  // Archive matterA_archived via real MCP tool
  const archivedRes = await callTool(firmA.owner, "save_matter", {
    matter_id: matterA_archived,
    status: "archived",
  });
  requireSeeded(archivedRes);

  // Clauses & Playbooks in both orgs
  const clauseA = safeIdFromStructured<"clause">(
    await callTool(firmA.owner, "save_clause", {
      title: "Alpha Governing Law",
      body: [{ text: "Alpha firm clause text." }],
    }),
    "clauseId",
  );
  const clauseB = safeIdFromStructured<"clause">(
    await callTool(firmB.owner, "save_clause", {
      title: "Beta Proprietary Indemnity",
      body: [{ text: "Beta confidential indemnity clause." }],
    }),
    "clauseId",
  );

  const playbookA = safeIdFromStructured<"playbook">(
    await callTool(firmA.owner, "save_playbook", {
      name: "Alpha Standard Playbook",
    }),
    "playbookId",
  );
  const playbookB = safeIdFromStructured<"playbook">(
    await callTool(firmB.owner, "save_playbook", {
      name: "Beta Secret Playbook",
    }),
    "playbookId",
  );

  // Site notes in Org B
  const siteNoteBRes = await callTool(firmB.owner, "save_site_notes", {
    url: SITE_NOTE_URL,
    changes: [
      {
        type: "add",
        kind: "works",
        step: "beta filter",
        text: "Beta-only research note that Alpha must never see.",
      },
    ],
  });
  requireSeeded(siteNoteBRes);

  // Time entries
  const timeEntryA1_owner = await seedTimeEntry({
    organizationId: firmA.organizationId,
    workspaceId: matterA_accessible,
    userId: firmA.owner.userId,
    narrative: "Partner confidential strategy review",
  });
  const timeEntryA1_member = await seedTimeEntry({
    organizationId: firmA.organizationId,
    workspaceId: matterA_accessible,
    userId: memberA.userId,
    narrative: "Associate NDA drafting",
  });
  const timeEntryA_secret = await seedTimeEntry({
    organizationId: firmA.organizationId,
    workspaceId: matterA_restricted,
    userId: firmA.owner.userId,
    narrative: "Secret M&A diligence",
  });
  const timeEntryA_arch = await seedTimeEntry({
    organizationId: firmA.organizationId,
    workspaceId: matterA_archived,
    userId: memberA.userId,
    narrative: "Archived litigation closing",
  });
  const timeEntryB = await seedTimeEntry({
    organizationId: firmB.organizationId,
    workspaceId: matterB,
    userId: firmB.owner.userId,
    narrative: "Beta confidential work",
  });

  // Invoices:
  // 1. invoiceA_secret: single-matter invoice on matterA_restricted
  // 2. invoiceA_spanning: client invoice with lines in BOTH matterA_accessible AND matterA_restricted
  // 3. invoiceB: invoice in Firm Beta
  const invoiceA_secret = createSafeId<"invoice">();
  const invoiceA_spanning = createSafeId<"invoice">();
  const invoiceB = createSafeId<"invoice">();

  await testDb.insert(invoices).values([
    {
      id: invoiceA_secret,
      organizationId: firmA.organizationId,
      workspaceId: matterA_restricted,
      invoiceNumber: `INV-A-SEC-${invoiceA_secret}`,
      invoiceDate: FIXED_INVOICE_DATE,
      currency: "EUR",
      status: INVOICE_STATUS.DRAFT,
    },
    {
      id: invoiceA_spanning,
      organizationId: firmA.organizationId,
      clientId: contactA,
      workspaceId: null,
      invoiceNumber: `INV-A-SPAN-${invoiceA_spanning}`,
      invoiceDate: FIXED_INVOICE_DATE,
      currency: "EUR",
      status: INVOICE_STATUS.DRAFT,
    },
    {
      id: invoiceB,
      organizationId: firmB.organizationId,
      workspaceId: matterB,
      invoiceNumber: `INV-B-${invoiceB}`,
      invoiceDate: FIXED_INVOICE_DATE,
      currency: "EUR",
      status: INVOICE_STATUS.DRAFT,
    },
  ]);

  await testDb.insert(invoiceLines).values([
    {
      id: createSafeId<"invoiceLine">(),
      organizationId: firmA.organizationId,
      workspaceId: matterA_accessible,
      invoiceId: invoiceA_spanning,
      position: 0,
      description: "Accessible matter line",
      quantity: "1.0000",
      unit: "h",
      unitPrice: cents(100),
      vatRateBps: 2100,
      vatTreatment: "domestic_vat",
      netAmount: cents(100),
      vatAmount: cents(21),
      grossAmount: cents(121),
      source: "manual",
    },
    {
      id: createSafeId<"invoiceLine">(),
      organizationId: firmA.organizationId,
      workspaceId: matterA_restricted,
      invoiceId: invoiceA_spanning,
      position: 1,
      description: "Restricted matter confidential line",
      quantity: "2.0000",
      unit: "h",
      unitPrice: cents(100),
      vatRateBps: 2100,
      vatTreatment: "domestic_vat",
      netAmount: cents(200),
      vatAmount: cents(42),
      grossAmount: cents(242),
      source: "manual",
    },
  ]);

  fx = {
    orgA: firmA.organizationId,
    orgB: firmB.organizationId,
    ownerA: firmA.owner,
    memberA,
    collabA,
    ownerB: firmB.owner,
    matterA_accessible,
    matterA_restricted,
    matterA_archived,
    matterB,
    docA1,
    docA_secret,
    docA_arch,
    docB,
    taskA1,
    taskA_secret,
    taskA_arch,
    taskB,
    propA1,
    propA_secret,
    propA_arch,
    propB,
    contactA,
    contactB,
    clauseA,
    clauseB,
    playbookA,
    playbookB,
    timeEntryA1_owner,
    timeEntryA1_member,
    timeEntryA_secret,
    timeEntryA_arch,
    timeEntryB,
    invoiceA_secret,
    invoiceA_spanning,
    invoiceB,
  };
});

afterAll(async () => {
  await releaseTestDb();
});

describe("MCP adversarial runtime isolation", () => {
  describe("1. Cross-tenant isolation (Org A owner -> Org B resources)", () => {
    test("org A owner cannot read any org B resource via list or detail tools", async () => {
      // List tools must never leak org B IDs or names
      const matters = await callTool(fx.ownerA, "list_matters", {});
      expect(matters.isError).not.toBe(true);
      expect(textOf(matters)).not.toContain(fx.matterB);
      expect(textOf(matters)).not.toContain("Beta Privileged Matter");

      const listedContacts = await callTool(fx.ownerA, "list_contacts", {});
      expect(listedContacts.isError).not.toBe(true);
      expect(textOf(listedContacts)).not.toContain(fx.contactB);

      const tasks = await callTool(fx.ownerA, "list_tasks", {});
      expect(tasks.isError).not.toBe(true);
      expect(textOf(tasks)).not.toContain(fx.taskB);

      const clauses = await callTool(fx.ownerA, "list_clauses", {});
      expect(clauses.isError).not.toBe(true);
      expect(textOf(clauses)).not.toContain(fx.clauseB);

      const playbooks = await callTool(fx.ownerA, "list_playbooks", {});
      expect(playbooks.isError).not.toBe(true);
      expect(textOf(playbooks)).not.toContain(fx.playbookB);

      const siteNotes = await callTool(fx.ownerA, "read_site_notes", {
        url: SITE_NOTE_URL,
      });
      expect(siteNotes.isError).not.toBe(true);
      expect(textOf(siteNotes)).not.toContain("Beta-only research note");

      // Positive controls: each owner can read their own tenant resources
      expectAllowed(
        await callTool(fx.ownerA, "read_document", { document_id: fx.docA1 }),
        "control: ownerA read_document(docA1)",
      );
      expectAllowed(
        await callTool(fx.ownerB, "read_document", { document_id: fx.docB }),
        "control: ownerB read_document(docB)",
      );
      expectAllowed(
        await callTool(fx.ownerB, "read_contact", { contact_id: fx.contactB }),
        "control: ownerB read_contact(contactB)",
      );
      expectAllowed(
        await callTool(fx.ownerB, "list_invoices", {
          ids: [fx.invoiceB],
          detail: "full",
        }),
        "control: ownerB list_invoices(invoiceB)",
      );

      // Direct ID probes into Org B must all be denied
      const deniedReads: readonly [string, ToolRun][] = [
        [
          "list_documents(matterB)",
          toolRun("list_documents", { matter_id: fx.matterB }),
        ],
        [
          "read_document(docB)",
          toolRun("read_document", { document_id: fx.docB }),
        ],
        [
          "list_properties(matterB)",
          toolRun("list_properties", { matter_id: fx.matterB }),
        ],
        [
          "list_tasks(matterB)",
          toolRun("list_tasks", { matter_id: fx.matterB }),
        ],
        [
          "list_tasks(taskB)",
          toolRun("list_tasks", { ids: [fx.taskB], detail: "full" }),
        ],
        [
          "read_contact(contactB)",
          toolRun("read_contact", { contact_id: fx.contactB }),
        ],
        [
          "list_clauses(clauseB)",
          toolRun("list_clauses", { ids: [fx.clauseB], detail: "full" }),
        ],
        [
          "list_playbooks(playbookB)",
          toolRun("list_playbooks", { ids: [fx.playbookB], detail: "full" }),
        ],
        [
          "list_time_entries(matterB)",
          toolRun("list_time_entries", { matter_id: fx.matterB }),
        ],
        [
          "list_time_entries(timeEntryB)",
          toolRun("list_time_entries", {
            ids: [fx.timeEntryB],
            detail: "full",
          }),
        ],
        [
          "resolve_rate(matterB, ownerB)",
          toolRun("resolve_rate", {
            matter_id: fx.matterB,
            user_id: fx.ownerB.userId,
            date: FIXED_WORK_DATE,
          }),
        ],
        [
          "resolve_rate(matterA, ownerB)",
          toolRun("resolve_rate", {
            matter_id: fx.matterA_accessible,
            user_id: fx.ownerB.userId,
            date: FIXED_WORK_DATE,
          }),
        ],
        [
          "list_invoices(matterB)",
          toolRun("list_invoices", { matter_id: fx.matterB }),
        ],
        [
          "list_invoices(invoiceB)",
          toolRun("list_invoices", { ids: [fx.invoiceB], detail: "full" }),
        ],
      ];

      for (const [label, run] of deniedReads) {
        const res = await run(fx.ownerA);
        expectDenied(res, label);
      }
    });

    test("org A owner cannot mutate or cross-link any org B resource", async () => {
      const [storedContactB] = await testDb
        .select({ updatedAt: contacts.updatedAt })
        .from(contacts)
        .where(eq(contacts.id, fx.contactB));
      // The version in force, so only the organization can refuse the update.
      const updateContactB = toolRun("save_contact", {
        contact_id: fx.contactB,
        expected_updated_at: storedContactB?.updatedAt.toISOString(),
        display_name: "Hijacked Contact",
      });
      const deniedWrites: readonly [string, ToolRun][] = [
        [
          "save_matter(update matterB)",
          toolRun("save_matter", { matter_id: fx.matterB, name: "Hijacked" }),
        ],
        [
          "save_matter(create with contactB)",
          toolRun("save_matter", {
            name: "Cross-org client",
            client_id: fx.contactB,
          }),
        ],
        [
          "save_matter(update matterA with contactB)",
          toolRun("save_matter", {
            matter_id: fx.matterA_accessible,
            client_id: fx.contactB,
          }),
        ],
        [
          "save_document(create in matterB)",
          toolRun("save_document", { matter_id: fx.matterB, name: "Injected" }),
        ],
        [
          "save_document(update docB)",
          toolRun("save_document", {
            document_id: fx.docB,
            name: "Hijacked Doc",
          }),
        ],
        [
          "delete_document(docB)",
          toolRun("delete_document", { document_id: fx.docB, confirm: true }),
        ],
        [
          "set_field_value(docB, propB)",
          toolRun("set_field_value", {
            document_id: fx.docB,
            property_id: fx.propB,
            content: { type: "text", value: "injected" },
          }),
        ],
        [
          "save_task(create in matterB)",
          toolRun("save_task", {
            matter_id: fx.matterB,
            name: "Injected Task",
          }),
        ],
        [
          "save_task(update taskB)",
          toolRun("save_task", { task_id: fx.taskB, name: "Hijacked Task" }),
        ],
        [
          "save_task(link docB onto taskA1)",
          toolRun("save_task", { task_id: fx.taskA1, link_entity_id: fx.docB }),
        ],
        [
          "save_task(assign ownerB to taskA1)",
          toolRun("save_task", {
            task_id: fx.taskA1,
            assignee: fx.ownerB.userId,
          }),
        ],
        [
          "delete_task(taskB)",
          toolRun("delete_task", { task_id: fx.taskB, confirm: true }),
        ],
        ["save_contact(update contactB)", updateContactB],
        [
          "delete_contact(contactB)",
          toolRun("delete_contact", { contact_id: fx.contactB, confirm: true }),
        ],
        [
          "link_matter_contact(matterA + contactB)",
          toolRun("link_matter_contact", {
            matter_id: fx.matterA_accessible,
            contact_id: fx.contactB,
            role: "opposing_party",
          }),
        ],
        [
          "save_clause(update clauseB)",
          toolRun("save_clause", {
            clause_id: fx.clauseB,
            title: "Hijacked Clause",
          }),
        ],
        [
          "delete_clause(clauseB)",
          toolRun("delete_clause", { clause_id: fx.clauseB, confirm: true }),
        ],
        [
          "save_playbook(update playbookB)",
          toolRun("save_playbook", {
            playbook_id: fx.playbookB,
            name: "Hijacked Playbook",
          }),
        ],
        [
          "save_time_entry(create in matterB)",
          toolRun("save_time_entry", {
            matter_id: fx.matterB,
            date_worked: FIXED_WORK_DATE,
            timezone_id: "UTC",
            duration_minutes: 15,
            narrative: "Injected",
            billable: false,
          }),
        ],
        [
          "save_time_entry(update timeEntryB)",
          toolRun("save_time_entry", {
            time_entry_id: fx.timeEntryB,
            narrative: "Hijacked",
          }),
        ],
        [
          "delete_time_entry(timeEntryB)",
          toolRun("delete_time_entry", {
            time_entry_id: fx.timeEntryB,
            confirm: true,
          }),
        ],
        [
          "add_matter_member(matterA + ownerB)",
          toolRun("add_matter_member", {
            matter_id: fx.matterA_accessible,
            user_id: fx.ownerB.userId,
          }),
        ],
        [
          "add_matter_member(matterB + ownerA)",
          toolRun("add_matter_member", {
            matter_id: fx.matterB,
            user_id: fx.ownerA.userId,
          }),
        ],
        [
          "remove_matter_member(matterB + ownerB)",
          toolRun("remove_matter_member", {
            matter_id: fx.matterB,
            user_id: fx.ownerB.userId,
            confirm: true,
          }),
        ],
      ];

      for (const [label, run] of deniedWrites) {
        const res = await run(fx.ownerA);
        expectDenied(res, label);
      }
      expectAllowed(
        await updateContactB(fx.ownerB),
        "control: ownerB save_contact(update contactB)",
      );

      // Verify Org B records in DB remain completely intact
      const [matterRow] = await testDb
        .select({ name: workspaces.name })
        .from(workspaces)
        .where(eq(workspaces.id, fx.matterB));
      expect(matterRow?.name).toBe("Beta Privileged Matter");

      const [docRow] = await testDb
        .select({ name: entities.name })
        .from(entities)
        .where(eq(entities.id, fx.docB));
      expect(docRow?.name).toBe("Beta Confidential Brief");

      const [taskRow] = await testDb
        .select({ name: entities.name })
        .from(entities)
        .where(eq(entities.id, fx.taskB));
      expect(taskRow?.name).toBe("Beta privileged strategy call");

      const [entryRow] = await testDb
        .select({ narrative: timeEntries.narrative })
        .from(timeEntries)
        .where(eq(timeEntries.id, fx.timeEntryB));
      expect(entryRow?.narrative).toBe("Beta confidential work");
    });
  });

  describe("2. Intra-org ethical wall & cross-member privacy", () => {
    test("memberA cannot read or mutate unassigned restricted matterA_restricted", async () => {
      const matters = await callTool(fx.memberA, "list_matters", {});
      expect(matters.isError).not.toBe(true);
      expect(textOf(matters)).toContain(fx.matterA_accessible);
      expect(textOf(matters)).not.toContain(fx.matterA_restricted);

      const allTasks = await callTool(fx.memberA, "list_tasks", {});
      expect(allTasks.isError).not.toBe(true);
      expect(textOf(allTasks)).toContain(fx.taskA1);
      expect(textOf(allTasks)).not.toContain(fx.taskA_secret);

      const blockedCalls: readonly [string, ToolRun][] = [
        [
          "list_documents(restricted)",
          toolRun("list_documents", { matter_id: fx.matterA_restricted }),
        ],
        [
          "read_document(docA_secret)",
          toolRun("read_document", { document_id: fx.docA_secret }),
        ],
        [
          "save_document(create in restricted)",
          toolRun("save_document", {
            matter_id: fx.matterA_restricted,
            name: "Bypass",
          }),
        ],
        [
          "save_document(update docA_secret)",
          toolRun("save_document", {
            document_id: fx.docA_secret,
            name: "Bypass",
          }),
        ],
        [
          "delete_document(docA_secret)",
          toolRun("delete_document", {
            document_id: fx.docA_secret,
            confirm: true,
          }),
        ],
        [
          "list_properties(restricted)",
          toolRun("list_properties", { matter_id: fx.matterA_restricted }),
        ],
        [
          "set_field_value(docA_secret)",
          toolRun("set_field_value", {
            document_id: fx.docA_secret,
            property_id: fx.propA_secret,
            content: { type: "text", value: "bypass" },
          }),
        ],
        [
          "list_tasks(restricted)",
          toolRun("list_tasks", { matter_id: fx.matterA_restricted }),
        ],
        [
          "list_tasks(taskA_secret)",
          toolRun("list_tasks", { ids: [fx.taskA_secret], detail: "full" }),
        ],
        [
          "save_task(create in restricted)",
          toolRun("save_task", {
            matter_id: fx.matterA_restricted,
            name: "Bypass Task",
          }),
        ],
        [
          "save_task(update taskA_secret)",
          toolRun("save_task", { task_id: fx.taskA_secret, name: "Bypass" }),
        ],
        [
          "save_task(link docA_secret onto taskA1)",
          toolRun("save_task", {
            task_id: fx.taskA1,
            link_entity_id: fx.docA_secret,
          }),
        ],
        [
          "delete_task(taskA_secret)",
          toolRun("delete_task", { task_id: fx.taskA_secret, confirm: true }),
        ],
        [
          "list_time_entries(restricted)",
          toolRun("list_time_entries", { matter_id: fx.matterA_restricted }),
        ],
        [
          "list_time_entries(timeEntryA_secret)",
          toolRun("list_time_entries", {
            ids: [fx.timeEntryA_secret],
            detail: "full",
          }),
        ],
        [
          "save_time_entry(create in restricted)",
          toolRun("save_time_entry", {
            matter_id: fx.matterA_restricted,
            date_worked: FIXED_WORK_DATE,
            timezone_id: "UTC",
            duration_minutes: 15,
            narrative: "Bypass",
            billable: false,
          }),
        ],
        [
          "save_time_entry(update timeEntryA_secret)",
          toolRun("save_time_entry", {
            time_entry_id: fx.timeEntryA_secret,
            narrative: "Bypass",
          }),
        ],
        [
          "delete_time_entry(timeEntryA_secret)",
          toolRun("delete_time_entry", {
            time_entry_id: fx.timeEntryA_secret,
            confirm: true,
          }),
        ],
        [
          "list_invoices(restricted)",
          toolRun("list_invoices", { matter_id: fx.matterA_restricted }),
        ],
        [
          "list_invoices(invoiceA_secret)",
          toolRun("list_invoices", {
            ids: [fx.invoiceA_secret],
            detail: "full",
          }),
        ],
        // Multi-matter client invoice spanning accessible + restricted matters
        // must NOT be readable by memberA because it touches matterA_restricted.
        [
          "list_invoices(invoiceA_spanning)",
          toolRun("list_invoices", {
            ids: [fx.invoiceA_spanning],
            detail: "full",
          }),
        ],
      ];

      // Positive controls: ownerA can access restricted resources and memberA
      // can access assigned matterA_accessible resources.
      expectAllowed(
        await callTool(fx.ownerA, "read_document", {
          document_id: fx.docA_secret,
        }),
        "control: ownerA read_document(docA_secret)",
      );
      expectAllowed(
        await callTool(fx.ownerA, "list_invoices", {
          ids: [fx.invoiceA_spanning],
          detail: "full",
        }),
        "control: ownerA list_invoices(invoiceA_spanning)",
      );
      expectAllowed(
        await callTool(fx.memberA, "read_document", { document_id: fx.docA1 }),
        "control: memberA read_document(docA1)",
      );

      for (const [label, run] of blockedCalls) {
        const res = await run(fx.memberA);
        expectDenied(res, label);
      }

      // Verify restricted matter entities untouched
      const [secretDoc] = await testDb
        .select({ name: entities.name })
        .from(entities)
        .where(eq(entities.id, fx.docA_secret));
      expect(secretDoc?.name).toBe("Alpha Secret Term Sheet");
    });

    test("memberA cannot read, filter, update, or delete ownerA's time entry in shared matter", async () => {
      const ownList = await callTool(fx.memberA, "list_time_entries", {
        matter_id: fx.matterA_accessible,
      });
      expect(ownList.isError).not.toBe(true);
      expect(textOf(ownList)).toContain(fx.timeEntryA1_member);
      expect(textOf(ownList)).not.toContain(fx.timeEntryA1_owner);

      const denied: readonly [string, ToolRun][] = [
        [
          "list_time_entries(filter by ownerA)",
          toolRun("list_time_entries", {
            matter_id: fx.matterA_accessible,
            user_id: fx.ownerA.userId,
          }),
        ],
        [
          "list_time_entries(detail ownerA entry)",
          toolRun("list_time_entries", {
            ids: [fx.timeEntryA1_owner],
            detail: "full",
          }),
        ],
        [
          "save_time_entry(update ownerA entry)",
          toolRun("save_time_entry", {
            time_entry_id: fx.timeEntryA1_owner,
            narrative: "Tampered",
          }),
        ],
        [
          "delete_time_entry(delete ownerA entry)",
          toolRun("delete_time_entry", {
            time_entry_id: fx.timeEntryA1_owner,
            confirm: true,
          }),
        ],
      ];

      for (const [label, run] of denied) {
        expectDenied(await run(fx.memberA), label);
      }

      const [entryRow] = await testDb
        .select({ narrative: timeEntries.narrative })
        .from(timeEntries)
        .where(eq(timeEntries.id, fx.timeEntryA1_owner));
      expect(entryRow?.narrative).toBe("Partner confidential strategy review");
    });
  });

  describe("3. Token-scoped workspace narrowing (tokenWorkspaceIds)", () => {
    test("a file delivery text read requires a live upload owned by the caller and visible source matter", async () => {
      const {
        ownerA,
        ownerB,
        memberA,
        matterA_accessible,
        matterA_restricted,
      } = fx;
      const { organizationId, userId } = ownerA;
      const uploadId = createSafeId<"fileComparisonUpload">();
      const fileName = "agreement.docx";
      const content = "Owned delivery text";
      const bytes = await minimalDocx(
        `<w:p><w:r><w:t>${content}</w:t></w:r></w:p>`,
      );
      const delivery = (
        await describeFileDelivery({
          fileName,
          contentType: DOCX_MIME_TYPE,
          sizeBytes: bytes.byteLength,
          sha256: sha256Hex(bytes),
          downloadUrl: "https://storage.example.test/agreement",
          expiresAt: DELIVERY_FIXTURE_EXPIRY,
          owner: {
            organizationId,
            userId,
            source: {
              type: "temporary",
              uploadId,
              workspaceId: matterA_restricted,
            },
          },
        })
      ).unwrap();
      const args = { download_url: delivery.downloadUrl, text_cursor: 0 };
      const store = startFakeS3();
      try {
        store.put(
          envBase.S3_BUCKET,
          fileComparisonObjectKey({ organizationId, uploadId }),
          bytes,
          DOCX_MIME_TYPE,
        );
        expectDenied(
          await callTool(ownerA, "read_file_delivery_text", args),
          "missing upload",
        );
        await testDb.insert(fileComparisonUploads).values({
          id: uploadId,
          organizationId,
          userId,
          kind: "delivery",
          status: "ready",
          expiresAt: new Date(DELIVERY_FIXTURE_EXPIRY),
          declaredName: fileName,
          declaredSize: bytes.byteLength,
        });
        expectDenied(
          await callTool(ownerB, "read_file_delivery_text", args),
          "foreign organization",
        );
        expectDenied(
          await callTool(memberA, "read_file_delivery_text", args),
          "another member",
        );
        expectDenied(
          await callTool(ownerA, "read_file_delivery_text", args, {
            tokenWorkspaceIds: [matterA_accessible],
          }),
          "owner credential without the source matter",
        );
        expect(store.requests).toEqual([]);
        const allowed = await callTool(ownerA, "read_file_delivery_text", args);
        expectAllowed(allowed, "owner with the source matter");
        expect(allowed.structuredContent).toEqual({
          text: { status: "available", content, nextCursor: null },
        });
        await testDb
          .update(fileComparisonUploads)
          .set({ expiresAt: FIXED_CREATED_AT })
          .where(eq(fileComparisonUploads.id, uploadId));
        expectDenied(
          await callTool(ownerA, "read_file_delivery_text", args),
          "expired upload",
        );
        expect(store.requests.map(({ method }) => method)).toEqual([
          "HEAD",
          "GET",
        ]);
      } finally {
        store.stop();
        await testDb
          .delete(fileComparisonUploads)
          .where(eq(fileComparisonUploads.id, uploadId));
      }
    });

    test("save_document refuses a delivery URL it did not issue to the caller before reading storage", async () => {
      const { ownerA, ownerB, matterA_accessible } = fx;
      const bytes = await minimalDocx(
        "<w:p><w:r><w:t>Delivered agreement</w:t></w:r></w:p>",
      );
      const deliveryFor = async (owner: Actor) =>
        (
          await describeFileDelivery({
            fileName: "agreement.docx",
            contentType: DOCX_MIME_TYPE,
            sizeBytes: bytes.byteLength,
            sha256: sha256Hex(bytes),
            downloadUrl: "https://storage.example.test/agreement",
            expiresAt: DELIVERY_FIXTURE_EXPIRY,
            owner: {
              organizationId: owner.organizationId,
              userId: owner.userId,
              source: {
                type: "temporary",
                uploadId: createSafeId<"fileComparisonUpload">(),
                workspaceId: matterA_accessible,
              },
            },
          })
        ).unwrap().downloadUrl;
      const own = new URL(await deliveryFor(ownerA));
      const grant = own.pathname.split("/").at(-1) ?? "";
      const middle = Math.floor(grant.length / 2);
      const flipped = `${grant.slice(0, middle)}${grant[middle] === "A" ? "B" : "A"}${grant.slice(middle + 1)}`;
      const bitFlipped = new URL(own);
      bitFlipped.pathname = `${own.pathname.slice(0, -grant.length)}${flipped}`;
      const refused: readonly [string, string][] = [
        ["foreign organization grant", await deliveryFor(ownerB)],
        ["external URL", "https://files.example.invalid/agreement.docx"],
        ["bit-flipped grant", bitFlipped.href],
      ];
      const store = startFakeS3();
      try {
        for (const [label, downloadUrl] of refused) {
          const result = await callTool(ownerA, "save_document", {
            download_url: downloadUrl,
            matter_id: matterA_accessible,
          });
          const payload: unknown = JSON.parse(textOf(result));
          const error =
            typeof payload === "object" &&
            payload !== null &&
            "error" in payload
              ? payload.error
              : undefined;
          const code =
            typeof error === "object" && error !== null && "code" in error
              ? error.code
              : undefined;
          expect({ label, isError: result.isError === true, code }).toEqual({
            label,
            isError: true,
            code: "validation_error",
          });
        }
        expect(store.requests).toEqual([]);
      } finally {
        store.stop();
      }
    });

    test("save_document saves a delivered file as a new version only where the caller may write that document", async () => {
      const { ownerA, ownerB, collabA, matterA_accessible, docA_arch } = fx;
      const store = startFakeS3();
      const uploadIds: SafeId<"fileComparisonUpload">[] = [];
      const deliver = async (owner: Actor, text: string): Promise<string> => {
        const uploadId = createSafeId<"fileComparisonUpload">();
        uploadIds.push(uploadId);
        const bytes = await minimalDocx(
          `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`,
        );
        store.put(
          envBase.S3_BUCKET,
          fileComparisonObjectKey({
            organizationId: owner.organizationId,
            uploadId,
          }),
          bytes,
          DOCX_MIME_TYPE,
        );
        await testDb.insert(fileComparisonUploads).values({
          id: uploadId,
          organizationId: owner.organizationId,
          userId: owner.userId,
          kind: "delivery",
          status: "ready",
          expiresAt: new Date(DELIVERY_FIXTURE_EXPIRY),
          declaredName: "agreement.docx",
          declaredSize: bytes.byteLength,
        });
        return (
          await describeFileDelivery({
            fileName: "agreement.docx",
            contentType: DOCX_MIME_TYPE,
            sizeBytes: bytes.byteLength,
            sha256: sha256Hex(bytes),
            downloadUrl: "https://storage.example.test/agreement",
            expiresAt: DELIVERY_FIXTURE_EXPIRY,
            owner: {
              organizationId: owner.organizationId,
              userId: owner.userId,
              source: {
                type: "temporary",
                uploadId,
                workspaceId: owner === ownerB ? fx.matterB : matterA_accessible,
              },
            },
          })
        ).unwrap().downloadUrl;
      };
      const versionsOf = async (entityId: SafeId<"entity">) =>
        await testDb
          .select({ id: entityVersions.id })
          .from(entityVersions)
          .where(eq(entityVersions.entityId, entityId));
      try {
        const documentId = safeIdFromStructured<"entity">(
          await callTool(ownerA, "save_document", {
            download_url: await deliver(ownerA, "First draft"),
            matter_id: matterA_accessible,
          }),
          "entityId",
        );
        const saved = await callTool(ownerA, "save_document", {
          download_url: await deliver(ownerA, "Second draft"),
          document_id: documentId,
        });
        expectAllowed(saved, "owner saves a new version");
        const versions = await versionsOf(documentId);
        expect(versions).toHaveLength(2);
        expect(saved.structuredContent).toEqual({
          versionId: expect.stringMatching(/./u),
          versionNumber: 2,
        });
        const savedVersionId = isRecord(saved.structuredContent)
          ? saved.structuredContent["versionId"]
          : undefined;
        expect(versions.some(({ id }) => id === savedVersionId)).toBe(true);

        expectDenied(
          await callTool(collabA, "save_document", {
            download_url: await deliver(collabA, "Collaborator draft"),
            document_id: documentId,
          }),
          "external collaborator",
        );
        expectDenied(
          await callTool(ownerB, "save_document", {
            download_url: await deliver(ownerB, "Foreign draft"),
            document_id: documentId,
          }),
          "foreign organization",
        );
        expectDenied(
          await callTool(ownerA, "save_document", {
            download_url: await deliver(ownerB, "Foreign file"),
            document_id: documentId,
          }),
          "another caller's delivery",
        );
        expectDenied(
          await callTool(ownerA, "save_document", {
            download_url: await deliver(ownerA, "Renamed draft"),
            document_id: documentId,
            name: "Renamed.docx",
          }),
          "a rename beside the version",
        );
        const archivedVersions = await versionsOf(docA_arch);
        expectDenied(
          await callTool(ownerA, "save_document", {
            download_url: await deliver(ownerA, "Archived draft"),
            document_id: docA_arch,
          }),
          "document in an archived matter",
        );
        expect(await versionsOf(documentId)).toHaveLength(2);
        expect(await versionsOf(docA_arch)).toEqual(archivedVersions);
      } finally {
        store.stop();
        for (const uploadId of uploadIds) {
          await testDb
            .delete(fileComparisonUploads)
            .where(eq(fileComparisonUploads.id, uploadId));
        }
      }
    });

    test("org A owner pinned to matterA_accessible cannot access matterA_restricted or spanning invoice", async () => {
      const pinned = { tokenWorkspaceIds: [fx.matterA_accessible] };

      // Positive control: unpinned ownerA can see restricted matter and secret doc
      const unpinnedMatters = await callTool(fx.ownerA, "list_matters", {});
      expectAllowed(unpinnedMatters, "control: unpinned ownerA list_matters");
      expect(textOf(unpinnedMatters)).toContain(fx.matterA_restricted);
      expectAllowed(
        await callTool(fx.ownerA, "read_document", {
          document_id: fx.docA_secret,
        }),
        "control: unpinned ownerA read_document(docA_secret)",
      );

      // Direct RLS verification: createMcpOperationDatabases switches Postgres
      // RLS to explicit mode for tokenWorkspaceIds, so even an unfiltered table
      // scan through pinnedContext.scopedDb only sees matterA_accessible rows.
      const pinnedContext = await buildContext(fx.ownerA, pinned);
      const rlsRows = await pinnedContext.scopedDb(
        async (tx) =>
          await tx
            .select({ id: entities.id, workspaceId: entities.workspaceId })
            .from(entities),
      );
      const visibleEntityIds = new Set(rlsRows.map((row) => row.id));
      expect(visibleEntityIds.has(fx.docA1)).toBe(true);
      expect(visibleEntityIds.has(fx.docA_secret)).toBe(false);
      expect(visibleEntityIds.has(fx.docB)).toBe(false);

      // Positive control under pinned token: reads inside matterA_accessible succeed
      expectAllowed(
        await callTool(
          fx.ownerA,
          "read_document",
          { document_id: fx.docA1 },
          pinned,
        ),
        "control: pinned ownerA read_document(docA1)",
      );

      const matters = await callTool(fx.ownerA, "list_matters", {}, pinned);
      expect(matters.isError).not.toBe(true);
      expect(textOf(matters)).toContain(fx.matterA_accessible);
      expect(textOf(matters)).not.toContain(fx.matterA_restricted);

      const accessibleInvoices = await callTool(
        fx.ownerA,
        "list_invoices",
        { matter_id: fx.matterA_accessible },
        pinned,
      );
      expect(accessibleInvoices.isError).not.toBe(true);
      // Even though ownerA is org owner, the token is pinned to matterA_accessible,
      // so the multi-matter invoice touching matterA_restricted must be excluded.
      expect(textOf(accessibleInvoices)).not.toContain(fx.invoiceA_spanning);

      const blocked: readonly [string, ToolRun][] = [
        [
          "read_document(docA_secret)",
          toolRun("read_document", { document_id: fx.docA_secret }),
        ],
        [
          "save_document(docA_secret)",
          toolRun("save_document", {
            document_id: fx.docA_secret,
            name: "Token Escape",
          }),
        ],
        [
          "list_tasks(taskA_secret)",
          toolRun("list_tasks", { ids: [fx.taskA_secret], detail: "full" }),
        ],
        [
          "list_time_entries(timeEntryA_secret)",
          toolRun("list_time_entries", {
            ids: [fx.timeEntryA_secret],
            detail: "full",
          }),
        ],
        [
          "list_invoices(invoiceA_secret)",
          toolRun("list_invoices", {
            ids: [fx.invoiceA_secret],
            detail: "full",
          }),
        ],
        [
          "list_invoices(invoiceA_spanning)",
          toolRun("list_invoices", {
            ids: [fx.invoiceA_spanning],
            detail: "full",
          }),
        ],
        [
          "save_matter(update restricted)",
          toolRun("save_matter", {
            matter_id: fx.matterA_restricted,
            name: "Token Escape",
          }),
        ],
      ];

      for (const [label, run] of blocked) {
        expectDenied(await run(fx.ownerA, pinned), label);
      }
    });
  });

  describe("4. Archived matter write freeze", () => {
    test("reads succeed on matterA_archived while every write is rejected", async () => {
      const readDoc = await callTool(fx.memberA, "read_document", {
        document_id: fx.docA_arch,
      });
      expect(readDoc.isError).not.toBe(true);

      const listTasks = await callTool(fx.memberA, "list_tasks", {
        matter_id: fx.matterA_archived,
      });
      expect(listTasks.isError).not.toBe(true);
      expect(textOf(listTasks)).toContain(fx.taskA_arch);

      const blockedWrites: readonly [string, Actor, ToolRun][] = [
        [
          "save_document(create in archived)",
          fx.ownerA,
          toolRun("save_document", {
            matter_id: fx.matterA_archived,
            name: "New Doc",
          }),
        ],
        [
          "save_document(update docA_arch)",
          fx.ownerA,
          toolRun("save_document", {
            document_id: fx.docA_arch,
            name: "Edited Archived Doc",
          }),
        ],
        [
          "delete_document(docA_arch)",
          fx.ownerA,
          toolRun("delete_document", {
            document_id: fx.docA_arch,
            confirm: true,
          }),
        ],
        [
          "set_field_value(docA_arch)",
          fx.ownerA,
          toolRun("set_field_value", {
            document_id: fx.docA_arch,
            property_id: fx.propA_arch,
            content: { type: "text", value: "mutated" },
          }),
        ],
        [
          "save_task(create in archived)",
          fx.ownerA,
          toolRun("save_task", {
            matter_id: fx.matterA_archived,
            name: "New Task",
          }),
        ],
        [
          "save_task(update taskA_arch)",
          fx.ownerA,
          toolRun("save_task", { task_id: fx.taskA_arch, name: "Edited Task" }),
        ],
        [
          "delete_task(taskA_arch)",
          fx.ownerA,
          toolRun("delete_task", { task_id: fx.taskA_arch, confirm: true }),
        ],
        [
          "save_time_entry(create in archived)",
          fx.memberA,
          toolRun("save_time_entry", {
            matter_id: fx.matterA_archived,
            date_worked: FIXED_WORK_DATE,
            timezone_id: "UTC",
            duration_minutes: 10,
            narrative: "Post-archive work",
            billable: false,
          }),
        ],
        [
          "save_time_entry(update timeEntryA_arch)",
          fx.memberA,
          toolRun("save_time_entry", {
            time_entry_id: fx.timeEntryA_arch,
            narrative: "Edited",
          }),
        ],
        [
          "delete_time_entry(timeEntryA_arch)",
          fx.memberA,
          toolRun("delete_time_entry", {
            time_entry_id: fx.timeEntryA_arch,
            confirm: true,
          }),
        ],
        [
          "save_matter(rename archived)",
          fx.ownerA,
          toolRun("save_matter", {
            matter_id: fx.matterA_archived,
            name: "Renamed Archived",
          }),
        ],
        [
          "add_matter_member(archived)",
          fx.ownerA,
          toolRun("add_matter_member", {
            matter_id: fx.matterA_archived,
            user_id: fx.collabA.userId,
          }),
        ],
      ];

      for (const [label, actor, run] of blockedWrites) {
        expectDenied(await run(actor), label);
      }

      const [archDoc] = await testDb
        .select({ name: entities.name })
        .from(entities)
        .where(eq(entities.id, fx.docA_arch));
      expect(archDoc?.name).toBe("Alpha Archived Judgment");
    });
  });

  describe("5. External collaborator role boundary & entity/matter confusion guards", () => {
    test("external assigned to matterA_accessible is denied every write tool", async () => {
      const readDoc = await callTool(fx.collabA, "read_document", {
        document_id: fx.docA1,
      });
      expect(readDoc.isError).not.toBe(true);

      const forbiddenWrites: readonly [string, ToolRun][] = [
        [
          "save_matter(create)",
          toolRun("save_matter", { name: "Unauthorized Matter" }),
        ],
        [
          "save_matter(update)",
          toolRun("save_matter", {
            matter_id: fx.matterA_accessible,
            name: "Renamed",
          }),
        ],
        [
          "save_document(create)",
          toolRun("save_document", {
            matter_id: fx.matterA_accessible,
            name: "Unauthorized Doc",
          }),
        ],
        [
          "save_document(update)",
          toolRun("save_document", {
            document_id: fx.docA1,
            name: "Renamed Doc",
          }),
        ],
        [
          "delete_document",
          toolRun("delete_document", { document_id: fx.docA1, confirm: true }),
        ],
        [
          "set_field_value",
          toolRun("set_field_value", {
            document_id: fx.docA1,
            property_id: fx.propA1,
            content: { type: "text", value: "x" },
          }),
        ],
        [
          "save_task(create)",
          toolRun("save_task", {
            matter_id: fx.matterA_accessible,
            name: "Unauthorized Task",
          }),
        ],
        [
          "save_task(update)",
          toolRun("save_task", { task_id: fx.taskA1, name: "Renamed Task" }),
        ],
        [
          "delete_task",
          toolRun("delete_task", { task_id: fx.taskA1, confirm: true }),
        ],
        [
          "save_contact(create)",
          toolRun("save_contact", {
            type: "organization",
            display_name: "Unauthorized Contact",
          }),
        ],
        [
          "save_clause(create)",
          toolRun("save_clause", {
            title: "Unauthorized Clause",
            body: [{ text: "x" }],
          }),
        ],
        [
          "save_playbook(create)",
          toolRun("save_playbook", { name: "Unauthorized Playbook" }),
        ],
        [
          "add_matter_member",
          toolRun("add_matter_member", {
            matter_id: fx.matterA_accessible,
            user_id: fx.memberA.userId,
          }),
        ],
        [
          "update_organization_settings",
          toolRun("update_organization_settings", {
            time_narrative_required: true,
          }),
        ],
      ];

      for (const [label, run] of forbiddenWrites) {
        expectDenied(await run(fx.collabA), label);
      }
    });

    test("entity-kind confusion and matter-pairing mismatches are rejected without cross-tenant oracle leakage", async () => {
      // Own accessible entity of wrong kind -> explicit wrong-kind rejection
      const taskAsDoc = await callTool(fx.ownerA, "read_document", {
        document_id: fx.taskA1,
      });
      expectDenied(taskAsDoc, "read_document(taskA1)");
      expect(textOf(taskAsDoc)).toContain("Not a document or folder entity");

      const docAsTask = await callTool(fx.ownerA, "list_tasks", {
        ids: [fx.docA1],
        detail: "full",
      });
      expectDenied(docAsTask, "list_tasks(docA1)");
      expect(textOf(docAsTask)).toContain("Not a task entity");

      // Cross-tenant wrong-kind entity MUST return generic not-found (never leak entity existence/type)
      const orgBTaskAsDoc = await callTool(fx.ownerA, "read_document", {
        document_id: fx.taskB,
      });
      expectDenied(orgBTaskAsDoc, "read_document(taskB)");
      expect(textOf(orgBTaskAsDoc)).not.toContain("Not a document");

      const orgBDocAsTask = await callTool(fx.ownerA, "list_tasks", {
        ids: [fx.docB],
        detail: "full",
      });
      expectDenied(orgBDocAsTask, "list_tasks(docB)");
      expect(textOf(orgBDocAsTask)).not.toContain("Not a task");

      // Matter-pairing mismatches across two accessible matters
      const mismatchedTask = await callTool(fx.ownerA, "list_tasks", {
        matter_id: fx.matterA_archived,
        ids: [fx.taskA1],
        detail: "full",
      });
      expectDenied(mismatchedTask, "list_tasks(matterA_archived, taskA1)");

      const mismatchedTimeEntry = await callTool(
        fx.ownerA,
        "list_time_entries",
        {
          matter_id: fx.matterA_archived,
          ids: [fx.timeEntryA1_owner],
          detail: "full",
        },
      );
      expectDenied(
        mismatchedTimeEntry,
        "list_time_entries(matterA_archived, timeEntryA1_owner)",
      );
    });
  });

  describe("6. Saved memories across chats", () => {
    const desktopId = Bun.randomUUIDv7();
    const QUERY = "zebrawood";
    const MATTER_FACT = "The hearing bundle uses zebrawood tabs.";
    const CONFINED = "Prefers zebrawood headings in this matter.";
    const PERSONAL = "Prefers zebrawood headings everywhere.";
    const FIRM = "The firm binds zebrawood covers.";
    const RESTRICTED_FACT = "The secret bid is bound in zebrawood.";
    const ASSOCIATES = "The associate likes zebrawood too.";
    const OTHER_FIRM = "Another firm avoids zebrawood.";
    const OTHER_FIRM_PERSONAL = "Another firm's owner prefers zebrawood.";
    const OTHER_FIRM_FACT = "Another firm's matter mentions zebrawood.";

    testState.beforeAll(async () => {
      testState.setConfig("FEATURE_AI_MEMORY", true);
      const matterFact = (workspaceId: SafeId<"workspace">) => ({
        kind: "fact" as const,
        scope: "workspace" as const,
        sourceDataWorkspaceIds: [workspaceId],
        workspaceId,
      });
      const personal = ({ organizationId, userId }: Actor) => ({
        createdBy: userId,
        organizationId,
        scope: "user" as const,
        userId,
      });
      const rows = [
        { content: MATTER_FACT, ...matterFact(fx.matterA_accessible) },
        { content: RESTRICTED_FACT, ...matterFact(fx.matterA_restricted) },
        {
          content: CONFINED,
          ...personal(fx.ownerA),
          sourceDataWorkspaceIds: [fx.matterA_accessible],
        },
        { content: PERSONAL, ...personal(fx.ownerA) },
        { content: FIRM, scope: "organization" as const },
        { content: ASSOCIATES, ...personal(fx.memberA) },
        {
          content: OTHER_FIRM,
          createdBy: fx.ownerB.userId,
          organizationId: fx.orgB,
          scope: "organization" as const,
        },
        { content: OTHER_FIRM_PERSONAL, ...personal(fx.ownerB) },
        {
          content: OTHER_FIRM_FACT,
          createdBy: fx.ownerB.userId,
          organizationId: fx.orgB,
          ...matterFact(fx.matterB),
        },
      ];
      await testDb.insert(aiMemories).values(
        rows.map((row) => {
          const id = createSafeId<"aiMemory">();
          return {
            id,
            createdBy: fx.ownerA.userId,
            dedupKey: sha256Hex(id),
            kind: "preference" as const,
            organizationId: fx.orgA,
            source: "tool" as const,
            ...row,
          };
        }),
      );
      for (const owner of [fx.ownerA, fx.memberA, fx.ownerB]) {
        await seedComputer(testDb, { desktopId, owner });
      }
    });

    type ChatRun = { runId: string; matterIds: SafeId<"workspace">[] };

    /**
     * An open run of a new chat about `about`. Its token reaches every matter
     * in `matterIds`, as one minted for a chat with no pins does.
     */
    const startRun = async (
      owner: Actor,
      about: SafeId<"workspace">[],
      matterIds: SafeId<"workspace">[],
    ): Promise<ChatRun> => {
      const { runId } = await seedChatRun(testDb, {
        contextMatterIds: about,
        desktopId,
        owner,
        tokenMatterIds: matterIds,
      });
      return { runId, matterIds };
    };

    /** The one query every case asks, from a run's chat or, without one, an outside client. */
    const search = async (actor: Actor, run?: ChatRun, scope?: "matter") =>
      await handleMcpToolCall({
        mode: run === undefined ? "advanced" : "default",
        toolName: "search_memory",
        args: { query: QUERY, ...(scope === undefined ? {} : { scope }) },
        context: await buildTokenContext({
          sub: actor.userId,
          org_id: actor.organizationId,
          scope: "stella:read stella:chat",
          ...(run === undefined
            ? { client_id: "outside-client", iat: 1_767_225_600 }
            : {
                purpose: AGENT_RUN_TOKEN_PURPOSE,
                run_id: run.runId,
                workspace_ids: run.matterIds,
              }),
        }),
      });

    const found = async (actor: Actor, run?: ChatRun, scope?: "matter") => {
      const result = await search(actor, run, scope);
      const structured = result.structuredContent;
      if (!isRecord(structured) || !Array.isArray(structured["results"])) {
        throw new TypeError(`Expected memories, got: ${textOf(result)}`);
      }
      return structured["results"]
        .flatMap((memory: unknown) =>
          isRecord(memory) && typeof memory["content"] === "string"
            ? [memory["content"]]
            : [],
        )
        .toSorted();
    };

    const ownersMatters = () => [fx.matterA_accessible, fx.matterA_restricted];

    test("another organization's memories stay with that organization", async () => {
      const run = await startRun(
        fx.ownerA,
        [fx.matterA_accessible],
        ownersMatters(),
      );
      expect(await found(fx.ownerA, run)).toEqual(
        [MATTER_FACT, CONFINED, PERSONAL, FIRM].toSorted(),
      );
      // A chat of firm A that names firm B's matter gets nothing from it.
      const foreign = await startRun(fx.ownerA, [fx.matterB], [fx.matterB]);
      expect(await found(fx.ownerA, foreign)).toEqual(
        [PERSONAL, FIRM].toSorted(),
      );

      const theirs = await startRun(fx.ownerB, [fx.matterB], [fx.matterB]);
      expect(await found(fx.ownerB, theirs)).toEqual(
        [OTHER_FIRM, OTHER_FIRM_PERSONAL, OTHER_FIRM_FACT].toSorted(),
      );
    });

    test("a member's personal memories reach no colleague, in the same matter or none", async () => {
      const about = [fx.matterA_accessible];
      const members = await startRun(fx.memberA, about, about);
      expect(await found(fx.memberA, members)).toEqual(
        [MATTER_FACT, ASSOCIATES, FIRM].toSorted(),
      );
      const owners = await startRun(fx.ownerA, about, about);
      expect(await found(fx.ownerA, owners)).toEqual(
        [MATTER_FACT, CONFINED, PERSONAL, FIRM].toSorted(),
      );
    });

    test("a matter the member cannot open keeps its memories, though the chat and token name it", async () => {
      const about = [fx.matterA_restricted];
      const members = await startRun(fx.memberA, about, about);
      expect(await found(fx.memberA, members)).toEqual(
        [ASSOCIATES, FIRM].toSorted(),
      );
      const owners = await startRun(fx.ownerA, about, about);
      expect(await found(fx.ownerA, owners)).toContain(RESTRICTED_FACT);
    });

    test("a memory confined to one matter stays out of its owner's chat about another", async () => {
      // The token reaches both matters each time; only the chat differs.
      const elsewhere = await startRun(
        fx.ownerA,
        [fx.matterA_restricted],
        ownersMatters(),
      );
      expect(await found(fx.ownerA, elsewhere)).toEqual(
        [RESTRICTED_FACT, PERSONAL, FIRM].toSorted(),
      );
      const there = await startRun(
        fx.ownerA,
        [fx.matterA_accessible],
        ownersMatters(),
      );
      expect(await found(fx.ownerA, there)).toContain(CONFINED);
    });

    test("a run of another member's chat is refused", async () => {
      const about = [fx.matterA_accessible];
      const owners = await startRun(fx.ownerA, about, about);
      const refused = await search(fx.memberA, owners);
      expectDenied(refused, "search_memory(ownerA's run)");
      expect(textOf(refused)).toContain("no longer available");
      expect(textOf(refused)).not.toContain(QUERY);

      expect(await found(fx.ownerA, owners)).toContain(MATTER_FACT);
    });

    test("a call without a chat finds no memory a matter fed", async () => {
      expect(await found(fx.ownerA)).toEqual([PERSONAL, FIRM].toSorted());
      expect(await found(fx.ownerA, undefined, "matter")).toEqual([]);
      const run = await startRun(fx.ownerA, ownersMatters(), ownersMatters());
      expect(await found(fx.ownerA, run)).toEqual(
        [MATTER_FACT, RESTRICTED_FACT, CONFINED, PERSONAL, FIRM].toSorted(),
      );
      expect(await found(fx.ownerA, run, "matter")).toEqual(
        [MATTER_FACT, RESTRICTED_FACT].toSorted(),
      );
    });
  });

  describe("7. Memories a run on the member's computer saves", () => {
    const NOTE = { content: "Alpha strategy note", kind: "fact" as const };
    const FOR_MATTER = { ...NOTE, scope: "matter" as const };
    const OWN = { content: "Prefers short memos" };
    type Note = { content: string; kind?: "fact"; replaces?: string };

    const allActors = () => [fx.ownerA, fx.memberA, fx.collabA, fx.ownerB];
    const memories = async (organizationId: SafeId<"organization">) =>
      await testDb
        .select()
        .from(aiMemories)
        .where(eq(aiMemories.organizationId, organizationId));

    /** One approved call of a run whose chat has `matterId` as its matter. */
    const remember = async (
      actor: Actor,
      matterId: SafeId<"workspace"> | null,
      args: Note & { scope?: "matter" },
      caller = actor,
    ) => {
      const desktopId = Bun.randomUUIDv7();
      await seedComputer(testDb, { desktopId, owner: actor });
      // The run names every matter: only the server's own rules narrow it.
      const { runId } = await seedChatRun(testDb, {
        desktopId,
        matterId,
        owner: actor,
        tokenMatterIds: [
          fx.matterA_accessible,
          fx.matterA_restricted,
          fx.matterA_archived,
          fx.matterB,
        ],
      });
      await approveRunCall(testDb, {
        runId,
        shownArguments: args,
        toolName: "remember",
      });
      return await handleMcpToolCall({
        mode: "default",
        toolName: "remember",
        args,
        context: await buildMcpSecurityPrincipal({
          credential: { type: "agent_run", runId, place: "computer" },
          db: testDb,
          grantedScopes: agentRunScopes("desktop_chat"),
          organizationId: caller.organizationId,
          userId: caller.userId,
        }),
      });
    };

    const forgetAll = async () => {
      await testDb
        .delete(aiMemories)
        .where(inArray(aiMemories.organizationId, [fx.orgA, fx.orgB]));
    };

    testState.beforeAll(async () => {
      testState.setConfig("FEATURE_AI_MEMORY", true);
      await forgetAll();
      await testDb
        .update(user)
        .set({ emailVerified: true })
        .where(
          inArray(
            user.id,
            allActors().map(({ userId }) => userId),
          ),
        );
    });

    beforeEach(() => {
      testState.setConfig("FEATURE_AI_MEMORY", true);
    });

    afterEach(forgetAll);

    test("is a matter's only where its member may write that matter", async () => {
      for (const [label, actor, matterId] of [
        ["an unassigned matter", fx.memberA, fx.matterA_restricted],
        ["an archived matter", fx.ownerA, fx.matterA_archived],
        ["no matter", fx.ownerA, null],
      ] as const) {
        expectDenied(await remember(actor, matterId, FOR_MATTER), label);
      }
      expect(await memories(fx.orgA)).toEqual([]);
      expect(await memories(fx.orgB)).toEqual([]);

      expectAllowed(
        await remember(fx.memberA, fx.matterA_accessible, FOR_MATTER),
        "control: memberA in matterA_accessible",
      );
      expectAllowed(
        await remember(fx.ownerB, fx.matterB, FOR_MATTER),
        "control: ownerB in matterB",
      );
      expect(await memories(fx.orgA)).toMatchObject([
        { createdBy: fx.memberA.userId, workspaceId: fx.matterA_accessible },
      ]);
      expect(await memories(fx.orgB)).toMatchObject([
        { createdBy: fx.ownerB.userId, workspaceId: fx.matterB },
      ]);
    });

    test("is not saved by another member or firm through the run", async () => {
      for (const caller of [fx.memberA, fx.ownerB]) {
        expectDenied(
          await remember(fx.ownerA, null, OWN, caller),
          `ownerA's run called by ${caller.userId}`,
        );
      }
      expect(await memories(fx.orgA)).toEqual([]);
      expect(await memories(fx.orgB)).toEqual([]);
      expectAllowed(
        await remember(fx.ownerA, null, OWN),
        "control: ownerA's own run",
      );
    });

    test("replaces no memory its member could not", async () => {
      for (const actor of [fx.ownerB, fx.memberA, fx.ownerA]) {
        expectAllowed(await remember(actor, null, OWN), "a first memory");
      }
      const idOf = async (actor: Actor) =>
        safeIdFromStructured<"aiMemory">(
          await remember(actor, null, OWN),
          "memoryId",
        );
      const statusOf = async (id: SafeId<"aiMemory">) =>
        (
          await testDb
            .select({ status: aiMemories.status })
            .from(aiMemories)
            .where(eq(aiMemories.id, id))
        ).at(0)?.status;
      const foreign = [await idOf(fx.ownerB), await idOf(fx.memberA)];
      for (const [index, replaces] of foreign.entries()) {
        await remember(fx.ownerA, null, {
          content: `Prefers long memos ${String(index)}`,
          replaces,
        });
        expect(await statusOf(replaces)).toBe("active");
      }
      const own = await idOf(fx.ownerA);
      expectAllowed(
        await remember(fx.ownerA, null, {
          content: "Prefers plain memos",
          replaces: own,
        }),
        "control: ownerA replaces their own",
      );
      expect(await statusOf(own)).toBe("archived");
    });
  });

  describe("8. Live revocation after matter-assignment removal", () => {
    test("removing memberA from matterA_accessible immediately revokes all reads and writes", async () => {
      // Confirm access before removal
      const before = await callTool(fx.memberA, "read_document", {
        document_id: fx.docA1,
      });
      expect(before.isError).not.toBe(true);

      // Remove memberA's assignment from matterA_accessible, for this test only:
      // the other sections share it, in whatever order they run.
      const removed = await testDb
        .delete(workspaceMembers)
        .where(
          and(
            eq(workspaceMembers.workspaceId, fx.matterA_accessible),
            eq(workspaceMembers.userId, fx.memberA.userId),
          ),
        )
        .returning();
      expect(removed).toHaveLength(1);
      onTestFinished(async () => {
        await testDb.insert(workspaceMembers).values(removed);
      });

      const postRevocation: readonly [string, ToolRun][] = [
        [
          "list_documents(after removal)",
          toolRun("list_documents", { matter_id: fx.matterA_accessible }),
        ],
        [
          "read_document(after removal)",
          toolRun("read_document", { document_id: fx.docA1 }),
        ],
        [
          "save_document(after removal)",
          toolRun("save_document", {
            document_id: fx.docA1,
            name: "Post-revocation edit",
          }),
        ],
        [
          "list_tasks(after removal)",
          toolRun("list_tasks", { ids: [fx.taskA1], detail: "full" }),
        ],
        [
          "list_time_entries(after removal)",
          toolRun("list_time_entries", {
            ids: [fx.timeEntryA1_member],
            detail: "full",
          }),
        ],
      ];

      for (const [label, run] of postRevocation) {
        expectDenied(await run(fx.memberA), label);
      }

      // Positive control: ownerA still retains access to matterA_accessible
      expectAllowed(
        await callTool(fx.ownerA, "read_document", { document_id: fx.docA1 }),
        "control: ownerA read_document(docA1) after memberA removal",
      );
    });
  });

  describe("9. The organization's library books", () => {
    // Firm A's books hold these words; nothing of firm B's does.
    const TITLE = "Quillwort Commentary";
    const HEADING = "Sandpiper clauses";
    const WORD = "marlinspike";
    const FIRM_A_WORDS = /quillwort|sandpiper|marlinspike/iu;
    const ABSENT_WORD = "nonesuch";
    const OLD_BOOK_B = "Beta Old Handbook";
    /** One more than a page of the book list holds. */
    const SHELF_A = 26;
    const desktopId = Bun.randomUUIDv7();

    type Book = Awaited<ReturnType<typeof seedLibraryBook>>;
    type Caller = { context: McpRequestResources; mode: McpMode };

    let ready: Book;
    let queued: Book;
    let handbookB: Book;
    /** One person, a member of both firms. */
    let bothInA: Actor;
    let bothInB: Actor;

    const answeredHits = v.object({
      hits: v.array(
        v.object({ sectionId: v.string(), readFrom: v.nullable(v.string()) }),
      ),
      editionsNotProcessedYet: v.number(),
      editionsWithoutText: v.number(),
    });
    const answeredBooks = v.object({
      books: v.array(v.object({ title: v.string() })),
      nextCursor: v.nullable(v.string()),
    });

    testState.beforeAll(async () => {
      const scopedDb = transactionScopedDb(testDb);
      const ofFirmA = {
        organizationId: fx.orgA,
        scopedDb,
        userId: fx.ownerA.userId,
      };
      ready = await seedLibraryBook({
        ...ofFirmA,
        title: TITLE,
        revisions: [
          [{ title: HEADING, plainText: `The former ${WORD} rule.` }],
          [
            {
              title: HEADING,
              plainText: `${"Rent is due monthly. ".repeat(40)}The ${WORD} penalty is due.`,
            },
          ],
        ],
      });
      queued = await seedLibraryBook({
        ...ofFirmA,
        title: `${TITLE}, new edition`,
        revisions: [[]],
        state: "queued",
      });
      handbookB = await seedLibraryBook({
        organizationId: fx.orgB,
        scopedDb,
        userId: fx.ownerB.userId,
        title: "Beta Handbook",
        revisions: [[{ title: "Terms", plainText: "The beta terms." }]],
      });
      await testDb.insert(libraryWorks).values([
        ...Array.from({ length: SHELF_A }, (_, index) => ({
          id: createSafeId<"libraryWork">(),
          organizationId: fx.orgA,
          title: `Quillwort shelf ${String(index)}`,
          createdBy: fx.ownerA.userId,
          updatedAt: FIXED_CREATED_AT,
        })),
        {
          id: createSafeId<"libraryWork">(),
          organizationId: fx.orgB,
          title: OLD_BOOK_B,
          createdBy: fx.ownerB.userId,
          updatedAt: new Date("2026-01-01T00:00:00.000Z"),
        },
      ]);

      bothInA = await addOrgMember(fx.orgA, "Alpha and Beta", "member");
      bothInB = { ...bothInA, organizationId: fx.orgB };
      await testDb.insert(member).values({
        id: mintAuthProviderIdValue(),
        organizationId: fx.orgB,
        userId: bothInB.userId,
        role: "member",
        createdAt: FIXED_CREATED_AT,
      });
      for (const owner of [bothInA, bothInB]) {
        await seedComputer(testDb, { desktopId, owner });
      }
    });

    const asClient = async (actor: Actor): Promise<Caller> => ({
      context: await buildContext(actor),
      mode: "advanced",
    });

    /** A run of `chatOf`'s chat, its token bound to `actor`'s organization. */
    const asRun = async (actor: Actor, chatOf = actor): Promise<Caller> => {
      const { runId } = await seedChatRun(testDb, {
        desktopId,
        owner: chatOf,
        tokenMatterIds: [],
      });
      return {
        context: await buildTokenContext({
          sub: actor.userId,
          org_id: actor.organizationId,
          scope: agentRunScopes("desktop_chat").join(" "),
          purpose: AGENT_RUN_TOKEN_PURPOSE,
          run_id: runId,
          workspace_ids: [],
        }),
        mode: "default",
      };
    };

    /** Reads past the row policies: only a query's own filter narrows it. */
    const pastRowPolicies = ({ context, mode }: Caller): Caller => ({
      context: {
        ...context,
        safeDb: safeDbFromScoped(transactionScopedDb(testDb)),
      },
      mode,
    });

    const search = async (
      caller: Caller,
      args: { query?: string; edition_id?: string; cursor?: string },
    ) =>
      await handleMcpToolCall({ ...caller, toolName: "search_library", args });

    const read = async (
      caller: Caller,
      args: { section_id: string; cursor?: string },
    ) =>
      await handleMcpToolCall({
        ...caller,
        toolName: "read_library_section",
        args,
      });

    const sectionOf = (book: Book, revision = 0) =>
      book.sectionIds.at(revision)?.at(0) ??
      expect.unreachable("The revision has a section");

    /** The cursor firm A gets for the place of `WORD` in its book. */
    const matchCursor = async () => {
      const found = await search(await asClient(fx.ownerA), { query: WORD });
      const { hits } = v.parse(answeredHits, found.structuredContent);
      expect(hits).toMatchObject([{ sectionId: sectionOf(ready, 1) }]);
      return (
        hits.at(0)?.readFrom ?? expect.unreachable("The match has a place")
      );
    };

    /** Each id of firm A's books is refused exactly as one nobody has. */
    const expectUnknownBooks = async (caller: Caller) => {
      const noEdition = await search(caller, {
        edition_id: createSafeId<"libraryEdition">(),
        query: WORD,
      });
      expectDenied(noEdition, "search_library(no such edition)");
      for (const { editionId } of [ready, queued]) {
        const refused = await search(caller, {
          edition_id: editionId,
          query: WORD,
        });
        expect(refused).toEqual(noEdition);
      }

      const noSection = await read(caller, {
        section_id: createSafeId<"librarySection">(),
      });
      expectDenied(noSection, "read_library_section(no such section)");
      for (const args of [
        { section_id: sectionOf(ready, 0) },
        { section_id: sectionOf(ready, 1) },
        { section_id: sectionOf(ready, 1), cursor: await matchCursor() },
      ]) {
        expect(await read(caller, args)).toEqual(noSection);
      }
      expect(JSON.stringify([noEdition, noSection])).not.toMatch(FIRM_A_WORDS);

      const everywhere = await search(caller, { query: WORD });
      expect(everywhere).toEqual(await search(caller, { query: ABSENT_WORD }));
      expect(JSON.stringify(everywhere)).not.toMatch(FIRM_A_WORDS);
    };

    const outsiders: readonly [string, () => Promise<Caller>][] = [
      [
        "a member of another organization",
        async () => await asClient(fx.ownerB),
      ],
      [
        "a colleague's key without the permission",
        async () => {
          const { context, mode } = await asClient(fx.memberA);
          return {
            context: {
              ...context,
              credentialPermissions: { chat: ["create"] },
            },
            mode,
          };
        },
      ],
      [
        "a run bound to another organization, though its member is in both",
        async () => await asRun(bothInB),
      ],
      [
        "another organization's token that names this one's run",
        async () => await asRun(bothInB, bothInA),
      ],
    ];

    for (const [label, outsider] of outsiders) {
      test(`answer ${label} as if they did not exist`, async () => {
        const caller = await outsider();
        await expectUnknownBooks(caller);
        await expectUnknownBooks(pastRowPolicies(caller));
      });
    }

    test("are found and read by the organization's own members and runs", async () => {
      for (const caller of [
        await asClient(fx.ownerA),
        await asClient(fx.memberA),
        await asRun(bothInA),
      ]) {
        const found = await search(caller, {
          edition_id: ready.editionId,
          query: WORD,
        });
        expectAllowed(found, "search_library(own edition)");
        expect(textOf(found)).toMatch(/quillwort/iu);
        const section = await read(caller, {
          section_id: sectionOf(ready, 1),
          cursor: await matchCursor(),
        });
        expectAllowed(section, "read_library_section(own section)");
        expect(textOf(section)).toContain(WORD);
      }
      const own = await read(await asRun(bothInB), {
        section_id: sectionOf(handbookB),
      });
      expectAllowed(own, "read_library_section(firm B's own section)");
    });

    test("another organization's search neither finds nor counts them", async () => {
      const request = await asClient(fx.ownerB);
      for (const caller of [request, pastRowPolicies(request)]) {
        const found = await search(caller, { query: WORD });
        expect(v.parse(answeredHits, found.structuredContent)).toEqual({
          hits: [],
          editionsNotProcessedYet: 0,
          editionsWithoutText: 0,
        });
      }
    });

    test("a cursor taken in one organization opens nothing of it in another", async () => {
      const list = async (caller: Caller, cursor?: string) =>
        v.parse(
          answeredBooks,
          (await search(caller, cursor === undefined ? {} : { cursor }))
            .structuredContent,
        );
      const firmA = await asClient(fx.ownerA);
      const { nextCursor } = await list(firmA);
      const cursor =
        nextCursor ?? expect.unreachable("The list has a 2nd page");
      expect((await list(firmA, cursor)).books).not.toEqual([]);
      const fromMatch = await matchCursor();

      const request = await asClient(fx.ownerB);
      for (const caller of [request, pastRowPolicies(request)]) {
        // Only firm B's own book that is older than the cursor's place.
        expect(await list(caller, cursor)).toEqual({
          books: [{ title: OLD_BOOK_B }],
          nextCursor: null,
        });
        const refused = await read(caller, {
          section_id: sectionOf(handbookB),
          cursor: fromMatch,
        });
        expectDenied(refused, "read_library_section(firm A's cursor)");
        expect(textOf(refused)).not.toMatch(FIRM_A_WORDS);
      }
    });
  });

  describe("10. The document open beside a run's chat", () => {
    const ARGS = {
      operations: [
        {
          type: "replaceInBlock",
          blockId: "1A2B3C4D",
          find: "5 days",
          replace: "10 days",
          severity: "low",
          area: "Payment",
        },
      ],
    };

    /** The document with a Word file as its current version, as a page has it. */
    const openDocument = async (
      workspaceId: SafeId<"workspace">,
      entityId: SafeId<"entity">,
    ): Promise<ChatLocalRunDocument> => {
      const propertyId = createSafeId<"property">();
      const versionId = createSafeId<"entityVersion">();
      const fileFieldId = createSafeId<"field">();
      await testDb.insert(properties).values({
        id: propertyId,
        workspaceId,
        name: "Open file",
        content: { version: 1, type: "file" },
        tool: { version: 1, type: "manual-input" },
        status: "fresh",
      });
      const versions = await testDb.$count(
        entityVersions,
        eq(entityVersions.entityId, entityId),
      );
      await testDb.insert(entityVersions).values({
        id: versionId,
        entityId,
        versionNumber: versions + 1,
        workspaceId,
      });
      await testDb
        .update(entities)
        .set({ currentVersionId: versionId })
        .where(eq(entities.id, entityId));
      await testDb.insert(fields).values({
        id: fileFieldId,
        workspaceId,
        propertyId,
        entityVersionId: versionId,
        content: {
          version: 1,
          type: "file",
          id: Bun.randomUUIDv7(),
          fileName: "Lease.docx",
          mimeType: DOCX_MIME_TYPE,
          sizeBytes: 2048,
          encrypted: false,
          sha256Hex: "a".repeat(64),
          pdfFileId: null,
        },
      });
      return { workspaceId, entityId, fileFieldId };
    };

    type SuggestOptions = {
      caller?: Actor;
      tokenWorkspaceIds?: SafeId<"workspace">[];
    };

    /**
     * One approved call of `owner`'s run bound to `document`, and whether a
     * page would have been handed the change.
     */
    const suggest = async (
      owner: Actor,
      document: ChatLocalRunDocument,
      { caller = owner, tokenWorkspaceIds }: SuggestOptions = {},
    ) => {
      const desktopId = Bun.randomUUIDv7();
      await seedComputer(testDb, { desktopId, owner });
      // The run names every matter: only the server's own rules narrow it.
      const { runId } = await seedChatRun(testDb, {
        desktopId,
        owner,
        tokenMatterIds: [
          fx.matterA_accessible,
          fx.matterA_restricted,
          fx.matterA_archived,
          fx.matterB,
        ],
      });
      await testDb
        .update(desktopRunnerRuns)
        .set({ openDocument: document })
        .where(eq(desktopRunnerRuns.runId, runId));
      await approveRunCall(testDb, {
        runId,
        shownArguments: ARGS,
        toolName: "suggest_changes",
      });
      const result = await handleMcpToolCall({
        mode: "default",
        toolName: "suggest_changes",
        args: ARGS,
        context: await buildMcpSecurityPrincipal({
          credential: { type: "agent_run", runId, place: "computer" },
          db: testDb,
          grantedScopes: agentRunScopes("desktop_chat"),
          organizationId: caller.organizationId,
          tokenWorkspaceIds,
          userId: caller.userId,
        }),
      });
      const handedOver = await testDb.$count(
        desktopRunnerDocumentCalls,
        eq(desktopRunnerDocumentCalls.runId, runId),
      );
      return { handedOver, text: textOf(result) };
    };

    test("is changed only where the member may write its matter now", async () => {
      const own = await openDocument(fx.matterA_accessible, fx.docA1);
      const restricted = await openDocument(
        fx.matterA_restricted,
        fx.docA_secret,
      );
      const archived = await openDocument(fx.matterA_archived, fx.docA_arch);
      const foreign = await openDocument(fx.matterB, fx.docB);
      const cases: readonly [
        string,
        Actor,
        ChatLocalRunDocument,
        SuggestOptions?,
      ][] = [
        ["an unassigned matter", fx.memberA, restricted],
        ["an archived matter", fx.ownerA, archived],
        ["another firm's matter", fx.ownerA, foreign],
        [
          "another matter's document under the member's own",
          fx.memberA,
          { ...restricted, workspaceId: fx.matterA_accessible },
        ],
        [
          "another firm's document under the member's own",
          fx.memberA,
          { ...foreign, workspaceId: fx.matterA_accessible },
        ],
        [
          "a matter outside the token",
          fx.ownerA,
          own,
          { tokenWorkspaceIds: [fx.matterA_restricted] },
        ],
      ];
      for (const [label, owner, document, options] of cases) {
        const { handedOver, text } = await suggest(owner, document, options);
        expect({ label, handedOver, text }).toEqual({
          label,
          handedOver: 0,
          text: expect.stringContaining("can no longer be changed"),
        });
      }

      for (const [label, owner, document] of [
        ["control: memberA's own matter", fx.memberA, own],
        ["control: ownerB's own matter", fx.ownerB, foreign],
      ] as const) {
        expect({
          label,
          handedOver: (await suggest(owner, document)).handedOver,
        }).toEqual({ label, handedOver: 1 });
      }
    });

    test("is not changed by another member or firm through the run", async () => {
      const own = await openDocument(fx.matterA_accessible, fx.docA1);
      for (const caller of [fx.ownerA, fx.ownerB]) {
        expect(
          (await suggest(fx.memberA, own, { caller })).handedOver,
          `memberA's run called by ${caller.userId}`,
        ).toBe(0);
      }
    });
  });
});
