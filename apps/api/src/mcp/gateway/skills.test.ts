import { Result } from "better-result";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { SKILL_REQUIRED_TOOLS_METADATA_KEY } from "@stll/skills";

import { noModelOfferedSkills } from "@/api/lib/agent-skills/invocation";
import { CHAT_SKILL_SOURCE } from "@/api/lib/agent-skills/skills";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { toSafeId } from "@/api/lib/branded-types";
import { DatabaseError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { McpGatewayLoadError } from "@/api/mcp/errors";
import { dispatchGatewayToolCall } from "@/api/mcp/gateway/dispatch-call";
import type { GatewayDispatchDependencies } from "@/api/mcp/gateway/dispatch-call";
import {
  exposeSkillTools,
  loadSkillPrompts,
  loadVisibleSkillTools,
  resolveSkillTool,
} from "@/api/mcp/gateway/skills";
import type { ResolvedSkillTool } from "@/api/mcp/gateway/skills";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
import { installRecordingAnalytics } from "@/api/tests/helpers/recording-telemetry";
import type { RecordingAnalytics } from "@/api/tests/helpers/recording-telemetry";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { transactionDouble } from "@/api/tests/helpers/test-transaction";

type SkillRow = {
  id: ReturnType<typeof toSafeId<"agentSkill">>;
  scope: "team" | "private";
  userId: string;
  slug: string;
  name: string;
  description: string;
  version: string | null;
  license: string | null;
  compatibility: string | null;
  metadata: Record<string, string>;
  body: string;
  invocation: "auto" | "manual";
  origin: "authored" | "bundled" | "upload" | "url";
};

const OWNER = "user_owner";

const skillRow = (
  overrides: Partial<SkillRow> & { slug: string },
): SkillRow => ({
  id: toSafeId<"agentSkill">(`skill_${overrides.slug}`),
  scope: "private",
  userId: OWNER,
  name: overrides.slug,
  description: `desc ${overrides.slug}`,
  version: "1.0.0",
  license: null,
  compatibility: null,
  metadata: {},
  body: `body ${overrides.slug}`,
  invocation: "auto",
  origin: "authored",
  ...overrides,
});

// The fake tx mirrors the real query chain
// (`select().from().where().orderBy().limit()`); only the terminal `.limit()`
// resolves, to the canned rows. The WHERE clause (org/user/enabled scoping) is
// enforced by Postgres, so a mocked builder cannot exercise it — see the note
// at the bottom of this file.
const createSelectBuilder = (rows: readonly SkillRow[]) => {
  const builder = {
    from: () => builder,
    where: () => builder,
    orderBy: () => builder,
    limit: async () => rows,
  };
  return builder;
};

const createContext = ({
  dbError,
  grantedScopes,
  rows = [],
}: {
  dbError?: DatabaseError;
  grantedScopes?: readonly string[];
  rows?: readonly SkillRow[];
} = {}): AuthorizedMcpRequestContext => {
  const tx = { select: () => createSelectBuilder(rows) };
  const safeDb: AuthorizedMcpRequestContext["safeDb"] = async (run) => {
    if (dbError) {
      return Result.err(dbError);
    }
    return Result.ok(await run(transactionDouble(tx)));
  };

  return asTestRaw<AuthorizedMcpRequestContext>({
    grantedScopes: grantedScopes ?? ["stella:skills"],
    memberRole: "owner",
    organizationId: toSafeId<"organization">("org_1"),
    recordAuditEvent: asTestRaw<AuditRecorder>(async () => undefined),
    safeDb,
    userId: toSafeId<"user">(OWNER),
  });
};

const installedOnly = (tools: readonly ResolvedSkillTool[]) =>
  tools.filter((tool) => tool.source === CHAT_SKILL_SOURCE.installed);

describe("MCP gateway skill tools", () => {
  let analytics: RecordingAnalytics;

  beforeEach(() => {
    analytics = installRecordingAnalytics();
  });

  afterEach(() => {
    analytics.restore();
  });

  test("namespaces each visible skill under the skill__ prefix", async () => {
    const context = createContext({
      rows: [skillRow({ slug: "alpha" }), skillRow({ slug: "beta" })],
    });

    const tools = installedOnly(
      await loadVisibleSkillTools({ context, mode: "advanced" }),
    );

    expect(tools.map((tool) => tool.exposedName)).toEqual([
      "skill__alpha",
      "skill__beta",
    ]);
  });

  test("a private skill shadows a team skill with the same slug", async () => {
    // Precedence is the security-relevant branch: a user's own private skill
    // must win over a team skill sharing its slug, never the reverse.
    const context = createContext({
      rows: [
        skillRow({
          id: toSafeId<"agentSkill">("skill_team_shared"),
          slug: "shared",
          scope: "team",
          userId: "user_other",
        }),
        skillRow({
          id: toSafeId<"agentSkill">("skill_private_shared"),
          slug: "shared",
          scope: "private",
        }),
      ],
    });

    const tools = installedOnly(
      await loadVisibleSkillTools({ context, mode: "advanced" }),
    );

    expect(tools).toHaveLength(1);
    expect(tools.at(0)).toMatchObject({
      id: toSafeId<"agentSkill">("skill_private_shared"),
    });
  });

  test("distinct slugs that sanitize to the same name get collision-safe names", async () => {
    // `data.report` and `data_report` are different slugs (no dedupe) but both
    // namespace to `skill__data_report`; the second must be disambiguated so a
    // dispatch by name can never resolve to the wrong skill.
    const context = createContext({
      rows: [
        skillRow({ slug: "data.report", body: "dotted" }),
        skillRow({ slug: "data_report", body: "underscored" }),
      ],
    });

    const tools = installedOnly(
      await loadVisibleSkillTools({ context, mode: "advanced" }),
    );

    const names = tools.map((tool) => tool.exposedName);
    expect(names).toHaveLength(2);
    expect(new Set(names).size).toBe(2);
    expect(names).toContain("skill__data_report");
    expect(names.some((name) => name.startsWith("skill__data_report_"))).toBe(
      true,
    );
  });

  test("exposes every skill of the chat catalog, up to the shared cap", () => {
    const catalog = Array.from(
      { length: LIMITS.agentSkillsChatMetadataMax },
      (_, i) => ({
        description: `desc ${String(i)}`,
        displayName: `Skill ${String(i)}`,
        command: null,
        id: toSafeId<"agentSkill">(`skill_${String(i)}`),
        invocation: "auto" as const,
        name: `skill-${String(i)}`,
        scope: "team" as const,
        source: CHAT_SKILL_SOURCE.installed,
        version: null,
      }),
    );

    expect(exposeSkillTools(catalog)).toHaveLength(catalog.length);
  });

  test("does not expose shipped skills as tools", async () => {
    const builtIn = {
      description: "Built-in guidance",
      displayName: "Built-in guidance",
      invocation: "auto",
      name: "playbook-builder",
      source: CHAT_SKILL_SOURCE.builtIn,
      version: null,
    } as const;

    expect(exposeSkillTools([builtIn])).toEqual([]);

    const context = createContext();
    expect(await loadVisibleSkillTools({ context, mode: "default" })).toEqual(
      noModelOfferedSkills<ResolvedSkillTool>(),
    );
    expect(
      await resolveSkillTool({
        context,
        mode: "default",
        toolName: "skill__playbook_builder",
      }),
    ).toBeNull();
  });

  test("propagates a load fault (captured, not swallowed) instead of an empty list when the DB read fails", async () => {
    // A DB outage must not be mistaken for "no skills": the loader throws a
    // distinct fault so tools/list fails loudly rather than silently dropping
    // every skill tool. bun-types declares `.rejects.toThrow` as void, so
    // awaiting it trips type-aware lint; capture the rejection explicitly
    // instead (mirrors external-tools.test.ts's load-fault assertion).
    const dbError = new DatabaseError({ message: "db unavailable" });
    const context = createContext({ dbError });

    const rejection: unknown = await loadVisibleSkillTools({
      context,
      mode: "advanced",
    })
      .then(() => null)
      .catch((error: unknown) => error);

    expect(rejection).toBeInstanceOf(McpGatewayLoadError);
    expect(
      analytics.exceptions().map((event) => event.properties),
    ).toMatchObject([
      { "error.class": "DatabaseError", source: "mcp-gateway-skills" },
    ]);
  });

  test("resolveSkillTool finds a skill by its exposed name", async () => {
    const context = createContext({
      rows: [skillRow({ slug: "alpha" }), skillRow({ slug: "beta" })],
    });

    const resolved = await resolveSkillTool({
      context,
      mode: "advanced",
      toolName: "skill__beta",
    });

    expect(resolved?.name).toBe("beta");
    expect(resolved?.exposedName).toBe("skill__beta");
  });

  test("lists a skill only to a session offered every tool it requires", async () => {
    const rows = [
      skillRow({ slug: "plain" }),
      skillRow({
        metadata: { [SKILL_REQUIRED_TOOLS_METADATA_KEY]: "save_playbook" },
        slug: "playbook-builder",
      }),
    ];
    const context = createContext({ rows });

    const writer = await loadVisibleSkillTools({
      context,
      mode: "advanced",
      scopes: ["stella:skills", "stella:knowledge_write"],
    });
    const reader = await loadVisibleSkillTools({
      context,
      mode: "advanced",
      scopes: ["stella:skills"],
    });

    expect(writer.map((tool) => tool.exposedName)).toEqual([
      "skill__plain",
      "skill__playbook_builder",
    ]);
    expect(reader.map((tool) => tool.exposedName)).toEqual(["skill__plain"]);
  });

  test("offers an advanced-only skill only on the advanced surface", async () => {
    const context = createContext({
      grantedScopes: ["stella:read", "stella:skills"],
      rows: [
        skillRow({
          metadata: { [SKILL_REQUIRED_TOOLS_METADATA_KEY]: "read_capability" },
          slug: "capability-reader",
        }),
      ],
    });

    const advanced = await loadVisibleSkillTools({
      context,
      mode: "advanced",
      scopes: context.grantedScopes,
    });
    const defaultSurface = await loadVisibleSkillTools({
      context,
      mode: "default",
      scopes: context.grantedScopes,
    });
    const advancedCall = await resolveSkillTool({
      context,
      mode: "advanced",
      toolName: "skill__capability_reader",
    });
    const defaultCall = await resolveSkillTool({
      context,
      mode: "default",
      toolName: "skill__capability_reader",
    });
    const dependencies = asTestRaw<GatewayDispatchDependencies>({
      readSkillTool: async ({ skill }: { skill: ResolvedSkillTool }) => ({
        type: "skill",
        skill: {
          ...skill,
          body: "Use read_capability.",
          compatibility: null,
          license: null,
          metadata: skill.metadata,
          origin: "authored",
          resources: [],
        },
      }),
      recordSkillReadAudit: async () => undefined,
      resolveSkillTool,
    });
    const advancedResult = await dispatchGatewayToolCall({
      args: {},
      context,
      dependencies,
      mode: "advanced",
      toolName: "skill__capability_reader",
    });
    const defaultResult = await dispatchGatewayToolCall({
      args: {},
      context,
      dependencies,
      mode: "default",
      toolName: "skill__capability_reader",
    });

    expect(advanced.map((tool) => tool.exposedName)).toContain(
      "skill__capability_reader",
    );
    expect(advancedCall?.availability).toEqual({ status: "available" });
    expect(advancedResult?.type).toBe("internal");
    if (advancedResult?.type !== "internal") {
      throw new TypeError("expected the advanced skill call to be internal");
    }
    expect(advancedResult.result.status).toBe("success");
    expect(defaultSurface.map((tool) => tool.exposedName)).not.toContain(
      "skill__capability_reader",
    );
    expect(defaultCall?.availability).toEqual({
      status: "unavailable",
      missingTools: ["read_capability"],
    });
    expect(defaultResult).toBeNull();
  });

  test("a compound tool counts only with every scope it needs", async () => {
    const context = createContext({
      rows: [
        skillRow({
          metadata: {
            [SKILL_REQUIRED_TOOLS_METADATA_KEY]: "save_filled_template",
          },
          slug: "fill-a-template",
        }),
      ],
    });

    const withoutTemplates = await loadVisibleSkillTools({
      context,
      mode: "advanced",
      scopes: ["stella:skills", "stella:documents_write"],
    });
    const withTemplates = await loadVisibleSkillTools({
      context,
      mode: "advanced",
      scopes: ["stella:skills", "stella:documents_write", "stella:templates"],
    });

    expect(withoutTemplates).toEqual(noModelOfferedSkills<ResolvedSkillTool>());
    expect(withTemplates.map((tool) => tool.name)).toEqual(["fill-a-template"]);
  });

  test("resolveSkillTool still finds a hidden skill, marked with what it lacks", async () => {
    const context = createContext({
      grantedScopes: ["stella:skills"],
      rows: [
        skillRow({
          metadata: { [SKILL_REQUIRED_TOOLS_METADATA_KEY]: "save_playbook" },
          slug: "playbook-builder",
        }),
      ],
    });

    const resolved = await resolveSkillTool({
      context,
      mode: "advanced",
      toolName: "skill__playbook_builder",
    });

    expect(resolved?.availability).toEqual({
      status: "unavailable",
      missingTools: ["save_playbook"],
    });
  });

  test("serves a manual skill as a prompt, never as a tool, and refuses a call to it", async () => {
    const context = createContext({
      rows: [
        skillRow({ slug: "auto-skill" }),
        skillRow({ invocation: "manual", slug: "manual-skill" }),
      ],
    });

    expect(
      installedOnly(
        await loadVisibleSkillTools({ context, mode: "advanced" }),
      ).map(({ name }) => name),
    ).toEqual(["auto-skill"]);
    expect(
      installedOnly(await loadSkillPrompts({ context, mode: "advanced" })).map(
        ({ exposedName }) => exposedName,
      ),
    ).toEqual(["skill__manual_skill"]);

    let reads = 0;
    const result = await dispatchGatewayToolCall({
      args: {},
      context,
      dependencies: asTestRaw<GatewayDispatchDependencies>({
        readSkillTool: async () => {
          reads += 1;
          return null;
        },
        recordSkillReadAudit: async () => undefined,
        resolveSkillTool,
      }),
      mode: "advanced",
      toolName: "skill__manual_skill",
    });

    expect(reads).toBe(0);
    expect(result).toMatchObject({
      type: "internal",
      result: { status: "error", error: { code: "unknown_tool" } },
    });
  });

  test("resolveSkillTool returns null for an unknown exposed name", async () => {
    const context = createContext({ rows: [skillRow({ slug: "alpha" })] });

    expect(
      await resolveSkillTool({
        context,
        mode: "advanced",
        toolName: "skill__missing",
      }),
    ).toBeNull();
  });
});

// NOT covered here (needs a live Postgres, Docker is down): the WHERE-clause
// visibility gate itself (organization scoping, `enabled = true`, and the
// `scope = 'team' OR userId = <caller>` predicate). Those filters run in the
// database, so a mocked query builder returns whatever rows it is handed and
// cannot prove the predicate. They belong in an integration test against a real
// DB. The `stella:skills` OAuth-scope gate lives in `gateway/list-tools.ts`, not
// this module, and is a separate seam.
