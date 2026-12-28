import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import { createTestClock } from "@stll/test-kit";

import { member, organization, user } from "@/api/db/auth-schema";
import type { SafeDb } from "@/api/db/safe-db";
import {
  clauses,
  entities,
  invoices,
  legalListItems,
  legalLists,
  legalListSections,
  templates,
} from "@/api/db/schema";
import {
  createMembershipSafeDb,
  createMembershipScopedDb,
} from "@/api/db/scoped";
import { runRegistryWriteTool } from "@/api/handlers/chat/tools/registry-adapter/run-registry-write-tool";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { LIST_PLAYBOOKS_PROJECTION } from "@/api/lib/chat/projections";
import { createChatRefRegistry } from "@/api/lib/chat/ref-registry";
import {
  createFeatureAccessSnapshot,
  decideFeatureAccess,
} from "@/api/lib/feature-access/policy";
import {
  FEATURE_REGISTRY,
  LEGAL_LISTS_FEATURE_ID,
} from "@/api/lib/feature-access/registry";
import type { DescribeTemplateResult } from "@/api/lib/templates/template-fill-service";
import { isRecord } from "@/api/lib/type-guards";
import { recordNewOrganizationAccessState } from "@/api/lib/usage/organization-access-state";
import { MCP_ALL_RESOURCE_SCOPES } from "@/api/mcp/constants";
import { loadAccessibleMcpWorkspaces } from "@/api/mcp/context";
import { TOOL_CONFIRMATION } from "@/api/mcp/tool-confirmation";
import {
  handleMcpToolCall,
  type McpCallToolName,
  type McpToolCall,
} from "@/api/mcp/tools";
import { filterUsableMcpWorkspaces } from "@/api/mcp/workspace-session-scope";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { uncheckedMcpToolName } from "@/api/tests/helpers/mcp-tool-args";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import { enrolledTimeBillingSnapshot } from "@/api/tests/helpers/time-billing-enrolment";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

/**
 * The list tools that also read one record, called as an MCP client calls
 * them, against a real database: `ids` keeps a page to the records named, and
 * `detail: "full"` reads one of them whole. The tools' earlier id inputs are
 * called too, and are answered in the shape those inputs had.
 *
 * list_templates has its own cases at the end: a template's full read opens
 * its DOCX in object storage, so only that description is replaced there, and
 * the rows it is selected from are real ones.
 */

// timeout: builds the PGlite schema, then seeds an organization through the tools.
setDefaultTimeout(120_000);

const clock = createTestClock();
const now = (): Date => new Date(clock.now());

type ListCase = {
  readonly tool:
    | "list_matters"
    | "list_tasks"
    | "list_clauses"
    | "list_playbooks"
    | "list_time_entries"
    | "list_invoices";
  /** The key the page's records are under. */
  readonly items: string;
  /** The id input the tool took before `ids`. */
  readonly earlierInput: string;
  /** The top-level keys a call through that input was answered with. */
  readonly earlierKeys: readonly string[];
  /** Whether a full read adds `detail` to its record, or the record is whole. */
  readonly addsDetail: boolean;
  /** Whether a page of this tool is scoped to a matter. */
  readonly listsInMatter: boolean;
};

const CASES: readonly ListCase[] = [
  {
    tool: "list_matters",
    items: "matters",
    earlierInput: "matter_id",
    earlierKeys: [
      "matter",
      "overview",
      "contacts",
      "contactsOverflow",
      "members",
    ],
    addsDetail: true,
    listsInMatter: false,
  },
  {
    tool: "list_tasks",
    items: "tasks",
    earlierInput: "task_id",
    earlierKeys: ["task"],
    addsDetail: true,
    listsInMatter: false,
  },
  {
    tool: "list_clauses",
    items: "clauses",
    earlierInput: "clause_id",
    earlierKeys: ["clause"],
    addsDetail: true,
    listsInMatter: false,
  },
  {
    tool: "list_playbooks",
    items: "items",
    earlierInput: "playbook_id",
    earlierKeys: ["playbook"],
    addsDetail: true,
    listsInMatter: false,
  },
  {
    tool: "list_time_entries",
    items: "entries",
    earlierInput: "time_entry_id",
    earlierKeys: ["entry"],
    addsDetail: false,
    listsInMatter: true,
  },
  {
    tool: "list_invoices",
    items: "invoices",
    earlierInput: "invoice_id",
    earlierKeys: ["invoice"],
    addsDetail: true,
    listsInMatter: true,
  },
];

const ALL_EARLIER_KEYS = CASES.flatMap(({ earlierKeys }) => earlierKeys);

type Caller = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
};

let testDb: TestDatabase;
let caller: Caller;
let matterId: string;
/** Two records of each tool, in the caller's organization. */
const seeded = new Map<ListCase["tool"], readonly [string, string]>();
/** The caller's templates, and one of another organization. */
let ownTemplates: readonly [string, string, string];
let otherOrganizationTemplate: string;
const otherOrganizationClause = toSafeId<"clause">(Bun.randomUUIDv7());

/** Resolved per call, as one MCP request does: matters change between calls. */
const requestContext = async (
  includeLegalLists = false,
): Promise<AuthorizedMcpRequestContext> => {
  const { organizationId, userId } = caller;
  const identity = {
    organizationId,
    serverValidatedWorkspaceIds: [],
    userId,
    // A Legal Lists caller's scope reads every list item; without the
    // feature, the database keeps a scope to work tasks.
    ...(includeLegalLists
      ? { featureAccessSnapshot: legalListsSnapshot() }
      : {}),
  };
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
    featureAccessSnapshot: includeLegalLists
      ? legalListsSnapshot()
      : enrolledTimeBillingSnapshot({ organizationId, userId }),
  });
};

/** The caller enrolled in time billing and granted Legal Lists. */
const legalListsSnapshot = () => {
  const { organizationId, userId } = caller;
  const timeBilling = enrolledTimeBillingSnapshot(caller);
  return createFeatureAccessSnapshot({
    organizationId,
    userId,
    decisions: new Map([
      ...timeBilling.decisions,
      [
        LEGAL_LISTS_FEATURE_ID,
        decideFeatureAccess({
          registry: FEATURE_REGISTRY,
          featureId: LEGAL_LISTS_FEATURE_ID,
          organizationId,
          userId,
          membership: true,
          user: { email: "owner@example.test", emailVerified: true },
          grants: {
            [LEGAL_LISTS_FEATURE_ID]: [
              { type: "organization", organizationId },
            ],
          },
        }),
      ],
    ]),
  });
};

const call = async <
  const TName extends McpCallToolName,
  const TArgs extends object,
>(
  toolName: TName,
  args: McpToolCall<TName, TArgs>["args"],
  testDependencies?: AuthorizedMcpRequestContext["testDependencies"],
) =>
  await handleMcpToolCall<TName, TArgs>({
    mode: "advanced",
    args,
    context: {
      ...(await requestContext()),
      ...(testDependencies === undefined ? {} : { testDependencies }),
    },
    toolName,
  });

/** A call by the caller granted Legal Lists. */
const callWithLegalLists = async <
  const TName extends McpCallToolName,
  const TArgs extends object,
>(
  toolName: TName,
  args: McpToolCall<TName, TArgs>["args"],
) =>
  await handleMcpToolCall<TName, TArgs>({
    mode: "advanced",
    args,
    context: await requestContext(true),
    toolName,
  });

/**
 * A call that sends a list tool's earlier single-id input (matter_id,
 * clause_id, template_id and their kin), which the schema no longer declares
 * and the alias layer still reads as `ids` with `detail: "full"`.
 */
const callEarlier = async (
  toolName: ListCase["tool"] | "list_templates",
  args: Record<string, unknown>,
  testDependencies?: AuthorizedMcpRequestContext["testDependencies"],
) =>
  await call(
    uncheckedMcpToolName(
      toolName,
      "sends the earlier single-id input, which the alias layer reads as ids",
    ),
    args,
    testDependencies,
  );

type ToolResult = Awaited<ReturnType<typeof call>>;

const textOf = (result: ToolResult): string => {
  const item = result.content.at(0);
  return item?.type === "text" ? item.text : "";
};

/** A successful call's payload; the response text names a failed one. */
const payloadOf = (result: ToolResult): Record<string, unknown> => {
  const { structuredContent } = result;
  if (result.isError === true || !isRecord(structuredContent)) {
    throw new Error(`Expected a payload, got: ${textOf(result)}`);
  }
  return structuredContent;
};

/** A refused call's error envelope. */
const refusalOf = (result: ToolResult): Record<string, unknown> => {
  expect(result.isError).toBe(true);
  const parsed: unknown = JSON.parse(textOf(result));
  if (!isRecord(parsed) || !isRecord(parsed["error"])) {
    throw new Error(`Expected an error envelope, got: ${textOf(result)}`);
  }
  return parsed["error"];
};

const recordsOf = (
  payload: Record<string, unknown>,
  items: string,
): Record<string, unknown>[] => {
  const records = payload[items];
  if (!Array.isArray(records) || !records.every((record) => isRecord(record))) {
    throw new Error(`Expected records under ${items}`);
  }
  return records;
};

const idsOf = (records: readonly Record<string, unknown>[]): string[] =>
  records.map((record) => String(record["id"]));
const created = async <
  const TName extends McpCallToolName,
  const TArgs extends object,
>(
  toolName: TName,
  args: McpToolCall<TName, TArgs>["args"],
  key: string,
): Promise<string> => {
  const id = payloadOf(await call<TName, TArgs>(toolName, args))[key];
  if (typeof id !== "string") {
    throw new TypeError(`${toolName} returned no ${key}`);
  }
  return id;
};

const pair = async (make: (index: number) => Promise<string>) =>
  [await make(1), await make(2)] as const;

const recordsFor = (tool: ListCase["tool"]): readonly [string, string] => {
  const records = seeded.get(tool);
  if (records === undefined) {
    throw new Error(`No records were seeded for ${tool}`);
  }
  return records;
};

/** What scopes a page of this tool; a full read needs none of it. */
const pageScope = ({ listsInMatter }: ListCase): Record<string, unknown> =>
  listsInMatter ? { matter_id: matterId } : {};

beforeAll(async () => {
  testDb = await getTestDb();
  const organizationId = mintAuthProviderId<"organization">();
  const userId = mintAuthProviderId<"user">();
  await testDb
    .insert(user)
    .values({ id: userId, name: "Owner", email: `${userId}@example.test` });
  await testDb.insert(organization).values({
    id: organizationId,
    name: "Firm",
    slug: `firm-${organizationId}`,
    createdAt: now(),
  });
  await recordNewOrganizationAccessState(testDb, {
    organizationId,
    now: now(),
  });
  await testDb.insert(member).values({
    id: mintAuthProviderIdValue(),
    organizationId,
    userId,
    role: "owner",
    createdAt: now(),
  });
  caller = { organizationId, userId };

  const matters = await pair(
    async (index) =>
      await created(
        "save_matter",
        { name: `Lease review ${String(index)}` },
        "matterId",
      ),
  );
  [matterId] = matters;
  seeded.set("list_matters", matters);
  // A third matter, which no call below names.
  await created("save_matter", { name: "Unrelated matter" }, "matterId");

  seeded.set(
    "list_tasks",
    await pair(
      async (index) =>
        await created(
          "save_task",
          { matter_id: matterId, name: `Draft notice ${String(index)}` },
          "taskId",
        ),
    ),
  );
  await created(
    "save_task",
    { matter_id: matterId, name: "Unrelated task" },
    "taskId",
  );

  seeded.set(
    "list_clauses",
    await pair(
      async (index) =>
        await created(
          "save_clause",
          {
            title: `Governing law ${String(index)}`,
            body: [{ text: "Czech law governs this agreement." }],
          },
          "clauseId",
        ),
    ),
  );
  await created(
    "save_clause",
    { title: "Unrelated clause", body: [{ text: "Notices are in writing." }] },
    "clauseId",
  );

  seeded.set(
    "list_playbooks",
    await pair(
      async (index) =>
        await created(
          "save_playbook",
          { name: `Lease playbook ${String(index)}` },
          "playbookId",
        ),
    ),
  );
  await created("save_playbook", { name: "Unrelated playbook" }, "playbookId");

  const timeEntry = async (narrative: string) =>
    await created(
      "save_time_entry",
      {
        matter_id: matterId,
        date_worked: now().toISOString().slice(0, 10),
        timezone_id: "UTC",
        duration_minutes: 30,
        narrative,
        // A billable entry needs a configured rate, which a new matter lacks.
        billable: false,
      },
      "timeEntryId",
    );
  seeded.set(
    "list_time_entries",
    await pair(
      async (index) => await timeEntry(`Reviewed lease ${String(index)}`),
    ),
  );
  await timeEntry("Unrelated work");

  // No tool creates an invoice, so the rows are written as the service does.
  const invoice = async (reference: string) => {
    const [row] = await testDb
      .insert(invoices)
      .values({
        organizationId,
        workspaceId: toSafeId<"workspace">(matterId),
        reference,
        invoiceDate: "2026-10-01",
        currency: "EUR",
      })
      .returning({ id: invoices.id });
    if (row === undefined) {
      throw new Error("The invoice was not written");
    }
    return row.id;
  };
  seeded.set(
    "list_invoices",
    await pair(async (index) => await invoice(`Fees ${String(index)}`)),
  );
  await invoice("Unrelated fees");

  // No tool creates a template without its DOCX, so the rows are written
  // directly: three of the caller's organization and one of another.
  const otherOrganizationId = mintAuthProviderId<"organization">();
  await testDb.insert(organization).values({
    id: otherOrganizationId,
    name: "Other firm",
    slug: `firm-${otherOrganizationId}`,
    createdAt: now(),
  });
  await testDb.insert(clauses).values({
    id: otherOrganizationClause,
    organizationId: otherOrganizationId,
    title: "Notices",
    body: [{ text: "Notices are in writing." }],
    createdBy: userId,
  });
  const template = async (
    owner: SafeId<"organization">,
    name: string,
  ): Promise<string> => {
    const id = toSafeId<"template">(Bun.randomUUIDv7());
    await testDb.insert(templates).values({
      id,
      organizationId: owner,
      name,
      fileName: `${name}.docx`,
      s3Key: `${owner}/templates/${id}.docx`,
      sizeBytes: 1,
      createdBy: userId,
    });
    return id;
  };
  ownTemplates = [
    await template(organizationId, "Engagement letter"),
    await template(organizationId, "Power of attorney"),
    await template(organizationId, "Unrelated template"),
  ];
  otherOrganizationTemplate = await template(
    otherOrganizationId,
    "Another firm's letter",
  );
});

afterAll(async () => {
  await releaseTestDb();
});

describe.each(CASES)("$tool selects records with ids and detail", (listed) => {
  const { tool, items, earlierInput, earlierKeys, addsDetail } = listed;

  test("a summary of several ids is a page of exactly those records", async () => {
    const [first, second] = recordsFor(tool);

    const payload = payloadOf(
      await call(tool, { ...pageScope(listed), ids: [first, second] }),
    );

    const records = recordsOf(payload, items);
    expect(records).toHaveLength(2);
    expect(new Set(idsOf(records))).toEqual(new Set([first, second]));
    expect(records.filter((record) => "detail" in record)).toEqual([]);
    expect(ALL_EARLIER_KEYS.filter((key) => key in payload)).toEqual([]);
  });

  test("a summary of one id names the level or leaves it out", async () => {
    const [first] = recordsFor(tool);

    const implied = payloadOf(
      await call(tool, { ...pageScope(listed), ids: [first] }),
    );
    const named = payloadOf(
      await call(tool, {
        ...pageScope(listed),
        ids: [first],
        detail: "summary",
      }),
    );

    expect(idsOf(recordsOf(implied, items))).toEqual([first]);
    expect(named).toEqual(implied);
  });

  test("a full read of one id is a page whose one record is whole", async () => {
    const [first] = recordsFor(tool);

    // No matter is named: a full read finds its record wherever it is.
    const payload = payloadOf(
      await call(tool, { ids: [first], detail: "full" }),
    );

    const records = recordsOf(payload, items);
    expect(idsOf(records)).toEqual([first]);
    expect(isRecord(records.at(0)?.["detail"])).toBe(addsDetail);
    expect(payload["nextCursor"] ?? null).toBeNull();
    // A caller of `ids` is answered in the current shape alone.
    expect(ALL_EARLIER_KEYS.filter((key) => key in payload)).toEqual([]);
  });

  test("a full read of several ids is refused with the way to read them", async () => {
    const [first, second] = recordsFor(tool);

    const error = refusalOf(
      await call(tool, { ids: [first, second], detail: "full" }),
    );

    expect(error["code"]).toBe("validation_error");
    expect(error["issues"]).toEqual([
      {
        path: "ids",
        message: 'detail "full" reads one record per call',
        reason: "conflict",
      },
    ]);
    expect(error["hint"]).toContain("Read one id at a time");
  });

  test("a full read without an id is refused", async () => {
    const error = refusalOf(
      await call(tool, { ...pageScope(listed), detail: "full" }),
    );

    expect(error["code"]).toBe("validation_error");
    expect(error["issues"]).toEqual([
      {
        path: "detail",
        message: 'detail "full" reads one record and needs its id in ids',
        reason: "missing",
      },
    ]);
  });

  test("an empty ids list is refused", async () => {
    const error = refusalOf(
      await call(tool, { ...pageScope(listed), ids: [] }),
    );

    expect(error["code"]).toBe("validation_error");
    expect(error["issues"]).toEqual([
      {
        path: "ids",
        message: "ids names at least one record",
        reason: "out_of_range",
      },
    ]);
  });

  test("the earlier id input reads the record in full, under the earlier keys too", async () => {
    const [first] = recordsFor(tool);

    const earlier = payloadOf(
      await callEarlier(tool, { [earlierInput]: first }),
    );
    const current = payloadOf(
      await call(tool, { ids: [first], detail: "full" }),
    );

    expect(earlierKeys.filter((key) => !(key in earlier))).toEqual([]);
    // Beside the earlier keys, the answer is the current one.
    const { [items]: earlierRecords, ...rest } = earlier;
    expect(earlierRecords).toEqual(current[items]);
    expect(
      new Set(Object.keys(rest).filter((key) => !earlierKeys.includes(key))),
    ).toEqual(new Set(Object.keys(current).filter((key) => key !== items)));
  });

  test("the earlier id input and ids together must agree", async () => {
    const [first, second] = recordsFor(tool);

    const error = refusalOf(
      await callEarlier(tool, { [earlierInput]: first, ids: [second] }),
    );

    expect(error["code"]).toBe("validation_error");
  });
});

describe("the earlier keys carry the record a full read returns", () => {
  test("a record read under one earlier key is the page's record detail", async () => {
    for (const { tool, items, earlierInput, earlierKeys } of CASES) {
      const [onlyKey, ...otherKeys] = earlierKeys;
      if (onlyKey === undefined || otherKeys.length > 0) {
        continue;
      }
      const [first] = recordsFor(tool);
      const payload = payloadOf(
        await callEarlier(tool, { [earlierInput]: first }),
      );
      const [record] = recordsOf(payload, items);
      expect({ tool, value: payload[onlyKey] }).toEqual({
        tool,
        value: isRecord(record?.["detail"]) ? record["detail"] : record,
      });
    }
  });

  test("a matter read under its earlier input keeps the matter and its overview apart", async () => {
    const [first] = recordsFor("list_matters");

    const payload = payloadOf(
      await callEarlier("list_matters", { matter_id: first }),
    );

    const [record] = recordsOf(payload, "matters");
    const detail = record?.["detail"];
    if (!isRecord(detail) || !isRecord(payload["matter"])) {
      throw new Error("Expected a matter with its overview");
    }
    expect(payload["matter"]["id"]).toBe(first);
    expect(payload["matter"]["name"]).toBe("Lease review 1");
    expect(payload["overview"]).toEqual(detail["overview"]);
    expect(payload["members"]).toEqual(detail["members"]);
  });
});

test("save_playbook links, replaces and clears a clause through full reads", async () => {
  // Version selection tests append snapshots to their own clauses in random order.
  const [first, second] = await pair(
    async (index) =>
      await created(
        "save_clause",
        {
          title: `Library terms ${String(index)}`,
          body: [{ text: "Czech law applies." }],
        },
        "clauseId",
      ),
  );
  const link = (clauseId: string) =>
    ({ source: "clause", clause_id: clauseId }) as const;
  const position = {
    mode: "graded",
    issue: "Governing law",
    severity: "high",
    tiers: { acceptable: [{ text: "Czech law applies" }] },
  } as const;
  const id = await created(
    "save_playbook",
    {
      name: "Library terms",
      positions: [
        {
          ...position,
          tiers: {
            ...position.tiers,
            ideal: { ...link(first), clause_version: 1 },
          },
        },
      ],
    },
    "playbookId",
  );
  const read = async () => {
    const page = v.parse(
      LIST_PLAYBOOKS_PROJECTION,
      payloadOf(await call("list_playbooks", { ids: [id], detail: "full" })),
    );
    const detail = page.items.at(0)?.detail;
    const item = detail?.positions.items.at(0);
    if (
      !detail ||
      item?.mode !== "graded" ||
      item.standard.source !== "tiers"
    ) {
      throw new TypeError("Expected the saved graded position");
    }
    expect(detail.positions.items).toHaveLength(1);
    expect(
      item.standard.tiers.acceptable.rules.map(({ text }) => text),
    ).toEqual(["Czech law applies"]);
    return {
      updatedAt: detail.updatedAt,
      sourceId: item.sourceId,
      ideal: item.standard.tiers.acceptable.ideal,
    };
  };
  const saved = await read();
  expect(saved.ideal).toEqual({
    source: "clause",
    clauseId: first,
    clauseVersion: 1,
  });
  const replace = async (
    updatedAt: string,
    ideal:
      | (ReturnType<typeof link> & { clause_version?: number })
      | { source: "clear" },
  ) =>
    await call("save_playbook", {
      playbook_id: id,
      expected_updated_at: updatedAt,
      positions: [
        {
          ...position,
          source_id: saved.sourceId,
          tiers: { ...position.tiers, ideal },
        },
      ],
    });
  const error = refusalOf(
    await replace(saved.updatedAt, link(otherOrganizationClause)),
  );
  expect(error["code"]).toBe("validation_error");
  expect(error["hint"]).toContain("list_clauses");
  expect(await read()).toEqual(saved);
  const missingVersion = refusalOf(
    await replace(saved.updatedAt, { ...link(first), clause_version: 2 }),
  );
  expect(missingVersion["code"]).toBe("validation_error");
  expect(missingVersion["hint"]).toContain("clause_version");
  expect(await read()).toEqual(saved);
  payloadOf(await replace(saved.updatedAt, link(second)));
  const replaced = await read();
  expect(replaced.sourceId).toBe(saved.sourceId);
  expect(replaced.ideal).toEqual({ source: "clause", clauseId: second });
  payloadOf(await replace(replaced.updatedAt, { source: "clear" }));
  const cleared = await read();
  expect(cleared.sourceId).toBe(saved.sourceId);
  expect(cleared.ideal).toBeUndefined();
});

describe("list_clauses reads one version of one clause", () => {
  const versionOf = async (clauseId: string): Promise<string> => {
    const opened = recordsOf(
      payloadOf(
        await call("list_clauses", { ids: [clauseId], detail: "full" }),
      ),
      "clauses",
    ).at(0);
    const updatedAt = opened?.["updatedAt"];
    if (typeof updatedAt !== "string") {
      throw new TypeError("Expected the current clause version timestamp");
    }
    // An update that snapshots leaves the clause with a stored version.
    await call("save_clause", {
      clause_id: clauseId,
      expected_updated_at: updatedAt,
      body: [{ text: "Czech law governs this agreement and its annexes." }],
      snapshot_version: true,
    });
    const payload = payloadOf(
      await call("list_clauses", { ids: [clauseId], detail: "full" }),
    );
    const detail = recordsOf(payload, "clauses").at(0)?.["detail"];
    const versions = isRecord(detail) ? detail["versions"] : undefined;
    const version: unknown = Array.isArray(versions)
      ? versions.at(0)
      : undefined;
    if (!isRecord(version) || typeof version["id"] !== "string") {
      throw new Error("Expected the clause to list a stored version");
    }
    return version["id"];
  };

  test("version_id with one id in full puts the version on the record", async () => {
    const [clauseId] = recordsFor("list_clauses");
    const versionId = await versionOf(clauseId);

    const payload = payloadOf(
      await call("list_clauses", {
        ids: [clauseId],
        detail: "full",
        version_id: versionId,
      }),
    );

    const [record] = recordsOf(payload, "clauses");
    expect(record?.["id"]).toBe(clauseId);
    expect(isRecord(record?.["version"])).toBe(true);
    expect("version" in payload).toBe(false);
  });

  test("version_id through the earlier input is answered under the earlier key too", async () => {
    const [clauseId] = recordsFor("list_clauses");
    const versionId = await versionOf(clauseId);

    const payload = payloadOf(
      await callEarlier("list_clauses", {
        clause_id: clauseId,
        version_id: versionId,
      }),
    );

    const [record] = recordsOf(payload, "clauses");
    expect(isRecord(payload["version"])).toBe(true);
    expect(payload["version"]).toEqual(record?.["version"]);
  });

  test.each([
    { name: "no id", args: () => ({}) },
    {
      name: "a summary",
      args: () => ({ ids: [recordsFor("list_clauses")[0]] }),
    },
  ])("version_id with $name is refused", async ({ args }) => {
    const [clauseId] = recordsFor("list_clauses");
    const versionId = await versionOf(clauseId);

    const error = refusalOf(
      await call("list_clauses", { ...args(), version_id: versionId }),
    );

    expect(error["code"]).toBe("validation_error");
    expect(error["hint"]).toContain('detail "full"');
  });
});

/**
 * A filter that keeps none of the seeded records of its tool. A listing is
 * narrowed by it; a read of one named record is not.
 */
const NARROWING: readonly {
  tool: ListCase["tool"];
  filters: Record<string, unknown>;
}[] = [
  {
    tool: "list_tasks",
    filters: { status: "no-such-status", date_from: "2999-01-01" },
  },
  { tool: "list_tasks", filters: { assignee: "unassigned", status: "x" } },
  { tool: "list_clauses", filters: { query: "indemnification carve-out" } },
  { tool: "list_invoices", filters: { document_type: "credit_note" } },
];

describe.each(NARROWING)(
  "$tool reads a named record whatever narrows a listing ($filters)",
  ({ tool, filters }) => {
    const listed = CASES.find((candidate) => candidate.tool === tool);
    if (listed === undefined) {
      throw new Error(`No case for ${tool}`);
    }
    const { items, earlierInput } = listed;

    test("a summary of the id is narrowed by the filter", async () => {
      const [first] = recordsFor(tool);

      const payload = payloadOf(
        await call(tool, { ...pageScope(listed), ...filters, ids: [first] }),
      );

      expect(recordsOf(payload, items)).toEqual([]);
    });

    test("a full read of the id is not", async () => {
      const [first] = recordsFor(tool);

      const payload = payloadOf(
        await call(tool, { ...filters, ids: [first], detail: "full" }),
      );

      expect(idsOf(recordsOf(payload, items))).toEqual([first]);
    });

    test("the earlier id input is not either", async () => {
      const [first] = recordsFor(tool);

      const payload = payloadOf(
        await callEarlier(tool, { ...filters, [earlierInput]: first }),
      );

      expect(idsOf(recordsOf(payload, items))).toEqual([first]);
    });
  },
);

test("save_task preserves the name and list placement after a refused chat update", async () => {
  const workspaceId = toSafeId<"workspace">(matterId);
  const placement = async (name: string) => {
    const listId = toSafeId<"legalList">(Bun.randomUUIDv7());
    const sectionId = toSafeId<"legalListSection">(Bun.randomUUIDv7());
    await testDb.insert(legalLists).values({ id: listId, workspaceId, name });
    await testDb.insert(legalListSections).values({
      id: sectionId,
      workspaceId,
      listId,
      name: "Open",
      position: "a",
    });
    return { list_id: listId, list_section_id: sectionId };
  };
  const initial = await placement("Original");
  const other = await placement("Destination");
  const name = "Review lease";
  const missingList = refusalOf(
    await callWithLegalLists("save_task", {
      matter_id: workspaceId,
      name,
      list_section_id: initial.list_section_id,
    }),
  );
  expect(missingList["code"]).toBe("validation_error");
  const id = payloadOf(
    await callWithLegalLists("save_task", {
      matter_id: workspaceId,
      name,
      ...initial,
    }),
  )["taskId"];
  if (typeof id !== "string") {
    throw new TypeError("save_task returned no taskId");
  }
  const entityId = toSafeId<"entity">(id);
  const readTask = async () =>
    await testDb
      .select({
        name: entities.name,
        list_id: legalListItems.listId,
        list_section_id: legalListItems.sectionId,
      })
      .from(entities)
      .innerJoin(legalListItems, eq(entities.id, legalListItems.entityId))
      .where(eq(entities.id, entityId));
  expect(await readTask()).toEqual([{ name, ...initial }]);

  const refRegistry = createChatRefRegistry();
  const taskId = refRegistry.toEntityRef({ entityId, workspaceId });
  for (const fields of [
    other,
    { list_id: other.list_id },
    { list_section_id: other.list_section_id },
    { ...other, description: "Amended text" },
  ]) {
    const result = await runRegistryWriteTool({
      context: await requestContext(true),
      refRegistry,
      toolName: "save_task",
      args: { task_id: taskId, name: "Revised lease", ...fields },
    });
    expect(await readTask()).toEqual([{ name, ...initial }]);
    expect(result.isErr() && result.error.kind).toBe("invalid-input");
    expect(result.isErr() && result.error.message).toContain(
      "only when creating a task",
    );
  }
  const opened = await testDb.query.entities.findFirst({
    where: { id: { eq: entityId } },
    columns: { updatedAt: true },
  });
  const update = await runRegistryWriteTool({
    context: await requestContext(true),
    refRegistry,
    toolName: "save_task",
    args: {
      task_id: taskId,
      name: "Revised lease",
      expected_updated_at: opened?.updatedAt?.toISOString(),
    },
  });
  expect(update.isOk()).toBe(true);
  expect(await readTask()).toEqual([{ name: "Revised lease", ...initial }]);
});

describe("list_tasks reads a list item of any type by its id", () => {
  /** A fact on the matter's list, which only a Legal Lists caller sees. */
  const factItem = async (): Promise<string> => {
    const id = payloadOf(
      await callWithLegalLists("save_task", {
        matter_id: matterId,
        name: "Lease signed on the first",
        item_type: "fact",
      }),
    )["taskId"];
    if (typeof id !== "string") {
      throw new TypeError("save_task returned no taskId");
    }
    return id;
  };

  test("a listing of the matter keeps to work tasks", async () => {
    const fact = await factItem();

    const payload = payloadOf(
      await callWithLegalLists("list_tasks", {
        matter_id: matterId,
        limit: 100,
      }),
    );

    expect(idsOf(recordsOf(payload, "tasks"))).not.toContain(fact);
  });

  test.each([
    { detail: "summary", inMatter: true },
    { detail: "full", inMatter: false },
  ])("ids answer it at $detail", async ({ detail, inMatter }) => {
    const fact = await factItem();

    const payload = payloadOf(
      await callWithLegalLists("list_tasks", {
        ...(inMatter ? { matter_id: matterId } : {}),
        ids: [fact],
        detail,
      }),
    );

    expect(idsOf(recordsOf(payload, "tasks"))).toEqual([fact]);
  });

  test("a caller without Legal Lists is not answered", async () => {
    const fact = await factItem();

    const refused = refusalOf(
      await call("list_tasks", { matter_id: matterId, ids: [fact] }),
    );

    expect(refused["code"]).toBe("not_found");
  });
});

describe("list_matters reads a named matter whatever its status", () => {
  test("a full read and the earlier input ignore the status a listing takes", async () => {
    const first = await created(
      "save_matter",
      { name: "Closed engagement" },
      "matterId",
    );
    payloadOf(
      await call("save_matter", { matter_id: first, status: "archived" }),
    );
    const narrowed = payloadOf(
      await call("list_matters", { ids: [first], status: "active" }),
    );
    expect(recordsOf(narrowed, "matters")).toEqual([]);

    const current = payloadOf(
      await call("list_matters", {
        ids: [first],
        detail: "full",
        status: "active",
      }),
    );
    const earlier = payloadOf(
      await callEarlier("list_matters", { matter_id: first, status: "active" }),
    );

    expect(idsOf(recordsOf(current, "matters"))).toEqual([first]);
    expect(idsOf(recordsOf(earlier, "matters"))).toEqual([first]);
  });
});

describe("list_templates selects records with ids and detail", () => {
  const described = {
    name: "Engagement letter",
    fields: [],
    conditions: [],
    computed: [],
    arrays: [],
    warnings: [],
  } satisfies DescribeTemplateResult;

  test("a listing holds the caller's templates and no other organization's", async () => {
    const payload = payloadOf(await call("list_templates", {}));

    expect(new Set(idsOf(recordsOf(payload, "templates")))).toEqual(
      new Set(ownTemplates),
    );
  });

  test("a summary of ids is a page of exactly the caller's records named", async () => {
    const [first, second] = ownTemplates;

    const payload = payloadOf(
      await call("list_templates", {
        ids: [first, second, otherOrganizationTemplate],
      }),
    );

    const records = recordsOf(payload, "templates");
    expect(new Set(idsOf(records))).toEqual(new Set([first, second]));
    expect(records.filter((record) => "detail" in record)).toEqual([]);
  });

  test("a summary of another organization's id is an empty page", async () => {
    const payload = payloadOf(
      await call("list_templates", { ids: [otherOrganizationTemplate] }),
    );

    expect(recordsOf(payload, "templates")).toEqual([]);
  });

  test("a full read of one id is a page whose one record is whole", async () => {
    const [first] = ownTemplates;

    const payload = payloadOf(
      await call(
        "list_templates",
        { ids: [first], detail: "full" },
        { describeStoredTemplate: async () => described },
      ),
    );

    const records = recordsOf(payload, "templates");
    expect(idsOf(records)).toEqual([first]);
    expect(isRecord(records.at(0)?.["detail"])).toBe(true);
  });

  test("the earlier id input reads the template under the earlier keys too", async () => {
    const [first] = ownTemplates;

    const payload = payloadOf(
      await callEarlier(
        "list_templates",
        { template_id: first },
        { describeStoredTemplate: async () => described },
      ),
    );

    expect(idsOf(recordsOf(payload, "templates"))).toEqual([first]);
    expect(payload["name"]).toBe("Engagement letter");
    expect(payload["fields"]).toEqual([]);
  });

  test("a full read of another organization's template is refused", async () => {
    // The stored template is looked up as the server does, so the refusal
    // is the tenant predicate's own.
    const result = await call("list_templates", {
      ids: [otherOrganizationTemplate],
      detail: "full",
    });

    expect(result.isError).toBe(true);
    expect(textOf(result)).not.toContain("Another firm's letter");
  });

  test("a described template is not attached to a row the caller cannot list", async () => {
    // Even were the description to resolve, the page is the caller's own.
    const result = await call(
      "list_templates",
      { ids: [otherOrganizationTemplate], detail: "full" },
      { describeStoredTemplate: async () => described },
    );

    expect(result.isError).toBe(true);
    expect(textOf(result)).not.toContain("Engagement letter");
  });
});
