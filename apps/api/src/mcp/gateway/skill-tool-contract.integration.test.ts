import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { listSkillMetadata } from "@stll/skills";

import { safeDbFromScoped } from "@/api/db/safe-db";
import type { SafeDb } from "@/api/db/safe-db";
import type { CachedMcpToolDefinition } from "@/api/db/schema";
import { agentSkills, libraryUsageEvents } from "@/api/db/schema";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeIdType } from "@/api/lib/branded-types";
import { toSafeId } from "@/api/lib/branded-types";
import { namespaceSkillToolName } from "@/api/lib/mcp-upstream/namespace";
import { SKILL_TOOL_OUTPUT } from "@/api/mcp/gateway/dynamic-tool-policy";
import {
  externalToolDefinition,
  toMcpTools,
} from "@/api/mcp/gateway/list-tools";
import { handleMcpToolCall, listMcpTools } from "@/api/mcp/tools";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
import { uncheckedMcpToolName } from "@/api/tests/helpers/mcp-tool-args";
import { installRecordingAnalytics } from "@/api/tests/helpers/recording-telemetry";
import type { RecordingAnalytics } from "@/api/tests/helpers/recording-telemetry";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import { validateFetchedToolsList } from "../../../../../packages/cli/src/registry-trust";

/**
 * End-to-end contract of the `skill__*` family through the served surface:
 * `tools/list` (`listMcpTools`) and `tools/call` (`handleMcpToolCall`) over
 * the real skill store. Skill names are account-specific and may carry a
 * collision suffix, so every assertion runs over whatever names the real
 * naming step produced rather than a hard-coded example.
 */

const testId = <T extends SafeIdType>() => toSafeId<T>(Bun.randomUUIDv7());

let testDb: TestDatabase;
let ids: TestIds;
let safeDb: SafeDb;

beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
  safeDb = safeDbFromScoped(transactionScopedDb(testDb));
});

afterAll(async () => {
  await releaseRlsFixture();
});

// One run id keeps this file's skills apart from the ones other suites put in
// the shared organization.
const RUN = Bun.randomUUIDv7().slice(-12);

const insertSkill = async ({
  body = "Do the thing.",
  metadata = { author: "team" },
  name,
  slug,
}: {
  body?: string;
  metadata?: Record<string, unknown>;
  name?: string;
  slug: string;
}) => {
  const id = testId<"agentSkill">();
  await testDb.insert(agentSkills).values({
    id,
    organizationId: ids.orgA,
    userId: ids.userA1,
    scope: "private",
    origin: "authored",
    slug,
    name: name ?? slug,
    description: `Instructions for ${slug}`,
    version: "1.0.0",
    metadata: asTestRaw<Record<string, string>>(metadata),
    contentHash: "0".repeat(64),
    body,
    enabled: true,
  });
  return id;
};

/** The uses recorded for one skill. */
const usesOfSkill = async (skillId: string) =>
  await testDb
    .select({ operationKey: libraryUsageEvents.operationKey })
    .from(libraryUsageEvents)
    .where(
      and(
        eq(libraryUsageEvents.itemKind, "skill"),
        eq(libraryUsageEvents.itemId, skillId),
      ),
    );

const createContext = ({
  organizationId = ids.orgA,
  userId = ids.userA1,
}: {
  organizationId?: TestIds["orgA"];
  userId?: TestIds["userA1"];
} = {}): AuthorizedMcpRequestContext =>
  asTestRaw<AuthorizedMcpRequestContext>({
    grantedScopes: ["stella:skills"],
    memberRole: "owner",
    organizationId,
    recordAuditEvent: asTestRaw<AuditRecorder>(async () => undefined),
    safeDb,
    userId,
  });

const upstreamTool = {
  description: "Look up a company by registration number",
  exposedName: "mcp__registry__lookup",
  inputSchema: {
    type: "object",
    properties: { number: { type: "string" } },
    required: ["number"],
  },
  rawName: "lookup",
  readOnlyHint: true,
} satisfies CachedMcpToolDefinition;

// `data.report-…` and `data_report-…` are distinct slugs that namespace to the
// same base name, so one of them is served under a collision suffix.
const SUMMARIZE_SLUG = `summarize-${RUN}`;
const DOTTED_SLUG = `data.report-${RUN}`;
const UNDERSCORED_SLUG = `data_report-${RUN}`;
const MALFORMED_SLUG = `malformed-${RUN}`;
const COLLIDING_NAME = `skill__data_report_${RUN}`;

const listSkillTools = async () => {
  const context = createContext();
  const tools = await listMcpTools(context, "advanced", context.grantedScopes);
  const served = tools.filter(
    (tool) => tool.name.startsWith("skill__") && tool.name.includes(RUN),
  );
  expect(served).toHaveLength(4);
  return served;
};

describe("skill tool output contract", () => {
  let analytics: RecordingAnalytics;
  let summarizeSkillId: string;
  let malformedSkillId: string;

  beforeAll(async () => {
    summarizeSkillId = await insertSkill({
      slug: SUMMARIZE_SLUG,
      name: "Summarize",
    });
    await insertSkill({ slug: DOTTED_SLUG, body: "dotted" });
    await insertSkill({ slug: UNDERSCORED_SLUG, body: "underscored" });
    // jsonb metadata is typed as string values but the store cannot enforce
    // it; a non-string value must never reach a client as structuredContent.
    malformedSkillId = await insertSkill({
      slug: MALFORMED_SLUG,
      metadata: { author: 1 },
    });
  });

  beforeEach(() => {
    analytics = installRecordingAnalytics();
  });

  afterEach(() => {
    analytics.restore();
  });

  test("tools/list advertises the shared skill outputSchema for every served skill name", async () => {
    const tools = await listSkillTools();

    const names = tools.map((tool) => tool.name);
    expect(names).toContain(COLLIDING_NAME);
    expect(names.some((name) => name.startsWith(`${COLLIDING_NAME}_`))).toBe(
      true,
    );
    for (const tool of tools) {
      expect(tool.outputSchema, tool.name).toEqual(
        SKILL_TOOL_OUTPUT.outputSchema,
      );
    }
  });

  test("the served listing, colliding skills included, passes the CLI's listing check", async () => {
    // One name outside the contract makes the CLI drop the whole listing.
    const tools = await listMcpTools(createContext(), "advanced", undefined);
    const names = tools.map((tool) => tool.name);
    expect(names).toContain(COLLIDING_NAME);
    expect(new Set(names).size).toBe(names.length);
    expect(validateFetchedToolsList(JSON.stringify({ tools }))).toMatchObject({
      ok: true,
    });
  });

  test("every skill tool is read-only, non-destructive and closed-world", async () => {
    const tools = await listSkillTools();

    for (const tool of tools) {
      expect(tool.annotations, tool.name).toMatchObject({
        destructiveHint: false,
        openWorldHint: false,
        readOnlyHint: true,
      });
    }
  });

  test("a skill call serves structuredContent that satisfies the advertised contract", async () => {
    const tools = await listSkillTools();
    const suffixed = tools.find((tool) =>
      tool.name.startsWith(`${COLLIDING_NAME}_`),
    );
    if (suffixed === undefined) {
      throw new Error("expected a collision-suffixed skill tool");
    }

    const result = await handleMcpToolCall({
      mode: "advanced",
      args: {},
      context: createContext(),
      toolName: uncheckedMcpToolName(
        suffixed.name,
        "names a collision-suffixed skill tool the gateway listed at run time",
      ),
    });

    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({
      compatibility: null,
      license: null,
      metadata: { author: "team" },
      origin: "authored",
      version: "1.0.0",
    });
    expect(result.content).toEqual([
      { type: "text", text: JSON.stringify(result.structuredContent) },
    ]);
    expect(
      v.safeParse(
        SKILL_TOOL_OUTPUT.outputSchemaSource,
        result.structuredContent,
      ).success,
    ).toBe(true);
  });

  test("a stored skill whose projection violates the contract fails through the internal_error envelope", async () => {
    const result = await handleMcpToolCall({
      mode: "advanced",
      args: {},
      context: createContext(),
      toolName: uncheckedMcpToolName(
        `skill__malformed_${RUN}`,
        "a skill tool only the gateway dispatches",
      ),
    });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
    const item = result.content.at(0);
    const parsed: unknown =
      item?.type === "text" ? JSON.parse(item.text) : undefined;
    expect(parsed).toMatchObject({
      error: { code: "internal_error", message: "Tool execution failed" },
    });
    expect(analytics.exceptions()).toHaveLength(1);
  });

  test("a served skill call records one use and a failed delivery records none", async () => {
    const summarize = (await listSkillTools()).find((tool) =>
      tool.name.startsWith(`skill__summarize_${RUN}`),
    );
    if (summarize === undefined) {
      throw new Error("expected the summarize skill tool");
    }

    const served = await handleMcpToolCall({
      mode: "advanced",
      args: {},
      context: createContext(),
      toolName: uncheckedMcpToolName(
        summarize.name,
        "names a skill tool the gateway listed at run time",
      ),
    });
    const failed = await handleMcpToolCall({
      mode: "advanced",
      args: {},
      context: createContext(),
      toolName: uncheckedMcpToolName(
        `skill__malformed_${RUN}`,
        "a skill tool only the gateway dispatches",
      ),
    });

    expect(served.isError).toBeUndefined();
    expect(await usesOfSkill(summarizeSkillId)).toHaveLength(1);
    expect(failed.isError).toBe(true);
    expect(await usesOfSkill(malformedSkillId)).toEqual([]);
    // The failed delivery is reported once, for the contract violation.
    expect(analytics.exceptions()).toHaveLength(1);
  });
});

describe("built-in skill guidance", () => {
  const builtInScopes = ["stella:skills", "stella:knowledge_write"];
  const builtInContext = (): AuthorizedMcpRequestContext => ({
    ...createContext({ organizationId: ids.orgB, userId: ids.userB1 }),
    grantedScopes: builtInScopes,
  });

  test.each(listSkillMetadata().map(({ name }) => name))(
    "%s is not exposed as a tool",
    async (name) => {
      const listed = (
        await listMcpTools(builtInContext(), "advanced", builtInScopes)
      ).find((tool) => tool.name === namespaceSkillToolName(name));

      expect(listed).toBeUndefined();
      const result = await handleMcpToolCall({
        mode: "advanced",
        args: {},
        context: builtInContext(),
        toolName: uncheckedMcpToolName(
          namespaceSkillToolName(name),
          "names a built-in skill's tool, which the gateway does not expose",
        ),
      });
      expect(result.isError).toBe(true);
    },
  );
});

describe("third-party connector tools keep their upstream contract", () => {
  test("the wire definition is the cached upstream one, with no stella outputSchema", () => {
    const external = toMcpTools([
      externalToolDefinition({
        cachedTool: upstreamTool,
        connectorDisplayName: "Registry",
      }),
    ]).at(0);
    if (external === undefined) {
      throw new Error("expected the connector tool to be projected");
    }

    expect("outputSchema" in external).toBe(false);
    expect(external.name).toBe(upstreamTool.exposedName);
    expect(external.inputSchema).toEqual(upstreamTool.inputSchema);
    expect(external.annotations).toMatchObject({
      destructiveHint: false,
      openWorldHint: true,
      readOnlyHint: true,
    });
  });
});
