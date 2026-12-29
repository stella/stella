import { afterAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { SKILL_REF_HREF_PREFIX } from "@stll/api-contract";
import { createTestState } from "@stll/test-state";

import { user } from "@/api/db/auth-schema";
import { templates } from "@/api/db/schema";
import { createMockTextAdapter } from "@/api/dev/register-mock-ai";
import { env } from "@/api/env";
import { createAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { registerTanStackMockTextAdapterFactory } from "@/api/lib/tanstack-ai-models";
import { CAPABILITY_TOOL_HANDLERS } from "@/api/mcp/capability-tools";
import type { McpMode } from "@/api/mcp/constants";
import { SKILL_TOOL_SCOPE } from "@/api/mcp/gateway/mode-policy";
import { TEMPLATE_TOOL_HANDLERS } from "@/api/mcp/template-tools";
import { insertTestSkill } from "@/api/tests/helpers/agent-skill-db";
import { createAiTextWork } from "@/api/tests/helpers/ai-text-work";
import { contextForMode } from "@/api/tests/helpers/authorized-mcp-context";
import { type FakeS3, startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { installFileComparisonCapacity } from "@/api/tests/helpers/file-comparison-capacity";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import {
  executeRowsSafeDb,
  executeRowsScopedDb,
} from "@/api/tests/helpers/pglite-rows-scoped-db";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";

const state = createTestState({ file: import.meta.path, config: env });
const ids = createTestIds();
let db: Awaited<ReturnType<typeof initAgentAuthTestDb>>;
let store: FakeS3;
const { seedTemplate, inMatter, setPolicy } = createAiTextWork({
  world: () => ({ db, ids, store }),
});
const templateId = createSafeId<"template">();
const slug = "lease-test";
const body = "Check the special lease provision first.";
const prompt = `Is this a lease? [Guide](${SKILL_REF_HREF_PREFIX}${slug})`;
const inputs: string[] = [];

// timeout: booting the complete PGlite schema can exceed the default hook budget.
state.beforeAll(async () => {
  db = await initAgentAuthTestDb();
  await installFileComparisonCapacity(db);
  await setupRlsTestData(db, ids);
  await db
    .update(user)
    .set({ emailVerified: true })
    .where(eq(user.id, ids.userA1));
  await setPolicy("off");
  store = startFakeS3();
  await insertTestSkill(db, {
    organizationId: ids.orgA,
    userId: ids.userA1,
    slug,
    body,
  });
  await seedTemplate(templateId, "document", [
    `{% if answer | checkbox | ai("${prompt}") %}`,
    "Lease terms.",
    "{% endif %}",
  ]);
  await db
    .update(templates)
    .set({
      manifest: {
        version: 1,
        fields: [{ path: "answer", inputType: "boolean", aiPrompt: prompt }],
        clauseSlots: [],
      },
    })
    .where(eq(templates.id, templateId));
  registerTanStackMockTextAdapterFactory((modelId) => ({
    ...createMockTextAdapter(modelId),
    structuredOutput: async ({ chatOptions }) => {
      inputs.push(JSON.stringify(chatOptions.messages));
      const data = {
        answers: [
          { id: "answer", answer: { type: "noul", noul: 1 }, evidence: null },
        ],
      };
      return { data, rawText: JSON.stringify(data) };
    },
  }));
}, 60_000);

afterAll(async () => {
  registerTanStackMockTextAdapterFactory(createMockTextAdapter);
  store.stop();
  await releaseAgentAuthTestDb();
});

const scopes = ["stella:read", "stella:templates", "stella:documents_write"];
const context = (mode: McpMode, grantedScopes: readonly string[]) => {
  const request = new Request("http://localhost/mcp", { method: "POST" });
  const organizationId = ids.orgA;
  const userId = ids.userA1;
  const handles = inMatter();
  const matter = {
    ...handles,
    safeDb: executeRowsSafeDb(handles.safeDb),
    scopedDb: executeRowsScopedDb(handles.scopedDb),
  };
  return contextForMode(mode)({
    ...matter,
    request,
    organizationId,
    userId,
    grantedScopes,
    memberRole: "owner",
    userEmail: "member@example.test",
    accessibleWorkspaceIds: [ids.wsA1],
    accessibleWorkspaceIdSet: new Set<string>([ids.wsA1]),
    accessibleWorkspaceStatusById: new Map([[ids.wsA1, "active" as const]]),
    accessibleWorkspaces: [{ id: ids.wsA1, status: "active" }],
    createOperationDatabaseScope: () => ({
      ...matter,
      pinServerValidatedWorkspaceId: (id) => id === ids.wsA1,
    }),
    recordAuditEvent: createAuditRecorder({
      organizationId,
      userId,
      request,
      server: null,
      workspaceId: null,
    }),
  });
};

const granted = [...scopes, SKILL_TOOL_SCOPE];
for (const path of [
  "preview_template_conditions",
  "templates.fills.create",
  "templates.fills.download",
  "templates.fills.preview",
  "templates.condition-decisions.get",
] as const) {
  describe(path, () => {
    test.each([
      {
        mode: "advanced",
        grantedScopes: granted,
        allowed: true,
        label: "authorized",
      },
      {
        mode: "advanced",
        grantedScopes: scopes,
        allowed: false,
        label: "missing scope",
      },
      {
        mode: "default",
        grantedScopes: granted,
        allowed: false,
        label: "excluded mode",
      },
    ] as const)("$label", async ({ mode, grantedScopes, allowed }) => {
      state.setConfig("USE_MOCK_AI", true);
      state.setConfig("REQUIRE_PERSONAL_AI_KEY", false);
      inputs.length = 0;
      const caller = context(mode, grantedScopes);
      const create = path === "templates.fills.create";
      // Exercise the executor itself even when discovery hides it on this surface.
      const result =
        path === "preview_template_conditions"
          ? await TEMPLATE_TOOL_HANDLERS.preview_template_conditions({
              context: caller,
              args: { template_id: templateId, values: {} },
            })
          : await CAPABILITY_TOOL_HANDLERS[
              create ? "write_capability" : "read_capability"
            ]({
              context: caller,
              args: {
                capability: path,
                input: {
                  params: create
                    ? { matterId: ids.wsA1, templateId }
                    : { templateId },
                  body: { values: {} },
                },
              },
            });
      expect(result).not.toMatchObject({ status: "error" });
      expect(inputs).toHaveLength(1);
      const input = inputs.join(",");
      expect(input).toContain("Is this a lease?");
      expect(input.includes(body)).toBe(allowed);
      expect(input.includes(`not available here: ${slug}`)).toBe(!allowed);
    });
  });
}
