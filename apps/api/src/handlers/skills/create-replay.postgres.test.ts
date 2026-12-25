import { panic } from "better-result";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { and, eq } from "drizzle-orm";

import { BLUEPRINTS } from "@stll/skills";

import {
  agentSkillComments,
  agentSkillProposals,
  agentSkillRevisions,
  agentSkills,
  auditLogs,
} from "@/api/db/schema";
import createComment from "@/api/handlers/skills/comments/create";
import createSkill from "@/api/handlers/skills/create";
import deleteSkill from "@/api/handlers/skills/delete";
import saveDraft from "@/api/handlers/skills/drafts/save";
import createFromBlueprint from "@/api/handlers/skills/from-blueprint/create";
import createProposal from "@/api/handlers/skills/proposals/create";
import createFromComments from "@/api/handlers/skills/proposals/from-comments/create";
import suggestImprovements from "@/api/handlers/skills/proposals/suggest-improvements/create";
import { unwrapStatus } from "@/api/http/status";
import { INSTALLED_SKILL_USE } from "@/api/lib/agent-skills/skill-publication";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import * as model from "@/api/lib/tanstack-ai-generate";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testModelAdmission } from "@/api/tests/helpers/model-dispatch-admission";
import { wireOrgAIConfig } from "@/api/tests/helpers/provider-wire-contract";
import { withSkillEditWorkflow } from "@/api/tests/helpers/skill-edit-workflow";
import { verifyStoredResponse } from "@/api/tests/helpers/write-workflow";

const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

type SkillFixture = Parameters<Parameters<typeof withSkillEditWorkflow>[1]>[0];

type StoredRows = (fixture: SkillFixture) => Promise<string[]>;

const storedSkills: StoredRows = async ({ context, organizationId }) =>
  await context.scopedDb(async (tx) => {
    const rows = await tx
      .select({ id: agentSkills.id })
      .from(agentSkills)
      .where(eq(agentSkills.organizationId, organizationId));
    return rows.map(({ id }) => id);
  });

const storedNotes: StoredRows = async ({ context, skillId }) =>
  await context.scopedDb(async (tx) => {
    const rows = await tx
      .select({ id: agentSkillComments.id })
      .from(agentSkillComments)
      .where(eq(agentSkillComments.skillId, skillId));
    return rows.map(({ id }) => id);
  });

const storedProposals: StoredRows = async ({ context, skillId }) =>
  await context.scopedDb(async (tx) => {
    const rows = await tx
      .select({ id: agentSkillProposals.id })
      .from(agentSkillProposals)
      .where(eq(agentSkillProposals.skillId, skillId));
    return rows.map(({ id }) => id);
  });

const recordedCreates = async (
  { context, organizationId }: SkillFixture,
  resourceType: (typeof AUDIT_RESOURCE_TYPE)[keyof typeof AUDIT_RESOURCE_TYPE],
) =>
  await context.scopedDb(async (tx) => {
    const rows = await tx
      .select({ id: auditLogs.resourceId })
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.organizationId, organizationId),
          eq(auditLogs.action, AUDIT_ACTION.CREATE),
          eq(auditLogs.resourceType, resourceType),
        ),
      );
    return rows.map(({ id }) => id);
  });

const keyed = (key: string) => ({
  route: "/v1/skills",
  request: new Request("https://example.test/v1/skills", {
    method: "POST",
    headers: { "Idempotency-Key": key },
  }),
});

type SendTwiceOptions = {
  fixture: SkillFixture;
  /** Sends the same body under `key`. */
  send: (key: string) => Promise<unknown>;
  idOf?: (answer: unknown) => unknown;
  stored: StoredRows;
  resourceType: (typeof AUDIT_RESOURCE_TYPE)[keyof typeof AUDIT_RESOURCE_TYPE];
};

const answerId = (answer: unknown) =>
  typeof answer === "object" && answer !== null && "id" in answer
    ? answer.id
    : undefined;

/** The same key twice stores one row; another key stores a second one. */
const expectOneRowPerKey = async ({
  fixture,
  send,
  idOf = answerId,
  stored,
  resourceType,
}: SendTwiceOptions) => {
  const before = await stored(fixture);
  const create = async (key: string) => {
    const { code = 200, value } = unwrapStatus(await send(key));
    expect({ code, value }).toMatchObject({ code: 200 });
    const id = idOf(value);
    return typeof id === "string"
      ? { id, value }
      : panic("The create answered no id");
  };

  const first = await create("first-attempt");
  await verifyStoredResponse(await send("first-attempt"), {
    value: first.value,
  });
  expect((await stored(fixture)).toSorted()).toEqual(
    [...before, first.id].toSorted(),
  );

  const second = await create("second-intent");
  expect(second.id).not.toBe(first.id);
  expect((await stored(fixture)).toSorted()).toEqual(
    [...before, first.id, second.id].toSorted(),
  );
  expect((await recordedCreates(fixture, resourceType)).toSorted()).toEqual(
    [first.id, second.id].toSorted(),
  );
};

const withPublishedSkill = async (
  run: (fixture: SkillFixture) => Promise<void>,
) =>
  await withSkillEditWorkflow(
    process.env["DATABASE_URL"] ?? panic("DATABASE_URL required"),
    run,
    INSTALLED_SKILL_USE,
  );

const latestRevisionId = async ({ context, skillId }: SkillFixture) =>
  await context.scopedDb(async (tx) => {
    const rows = await tx
      .select({ id: agentSkillRevisions.id })
      .from(agentSkillRevisions)
      .where(eq(agentSkillRevisions.skillId, skillId));
    return rows.at(0)?.id ?? panic("The skill has no revision");
  });

const sendNote = async (
  { context }: SkillFixture,
  revisionId: Awaited<ReturnType<typeof latestRevisionId>>,
  key: string,
) =>
  await createComment.handler(
    createTestHandlerContext<Parameters<typeof createComment.handler>[0]>({
      ...context,
      ...keyed(key),
      body: { revisionId, rangeStart: 0, rangeEnd: 4, body: "Which ones?" },
    }),
  );

const askingContext = (
  { context, organizationId }: SkillFixture,
  actionKind: Parameters<typeof testModelAdmission>[1],
) => ({
  ...context,
  modelAdmission: testModelAdmission(organizationId, actionKind),
  orgAIConfig: wireOrgAIConfig({
    provider: "openai",
    apiKey: "fixture",
    chatModel: "gpt-5.4-mini",
  }),
});

/** The model is the one boundary replaced. */
const answeringModel = () =>
  spyOn(model, "generateTanStackObjectForTask").mockResolvedValue({
    markdown: "Read the references. Cite each of them.",
    summary: "Asks for citations.",
  });

describe.skipIf(!enabled)("skill creates sent twice (postgres)", () => {
  let restoreModel: (() => void) | undefined;
  afterEach(() => {
    restoreModel?.();
    restoreModel = undefined;
  });

  test("a skill", async () => {
    await withPublishedSkill(async (fixture) => {
      await expectOneRowPerKey({
        fixture,
        send: async (key) =>
          await createSkill.handler(
            createTestHandlerContext<Parameters<typeof createSkill.handler>[0]>(
              {
                ...fixture.context,
                ...keyed(key),
                body: {
                  scope: "private",
                  name: "Notice review",
                  description: "Check a notice before it is served.",
                  body: "Check the delivery address.",
                },
              },
            ),
          ),
        stored: storedSkills,
        resourceType: AUDIT_RESOURCE_TYPE.AGENT_SKILL,
      });
    });
  });

  test("a skill started from a template", async () => {
    await withPublishedSkill(async (fixture) => {
      await expectOneRowPerKey({
        fixture,
        send: async (key) =>
          await createFromBlueprint.handler(
            createTestHandlerContext<
              Parameters<typeof createFromBlueprint.handler>[0]
            >({
              ...fixture.context,
              ...keyed(key),
              body: { scope: "private", blueprintId: BLUEPRINTS[0].id },
            }),
          ),
        stored: storedSkills,
        resourceType: AUDIT_RESOURCE_TYPE.AGENT_SKILL,
      });
    });
  });

  test("a reviewed draft from a chat", async () => {
    await withPublishedSkill(async (fixture) => {
      await expectOneRowPerKey({
        fixture,
        send: async (key) =>
          await saveDraft.handler(
            createTestHandlerContext<Parameters<typeof saveDraft.handler>[0]>({
              ...fixture.context,
              ...keyed(key),
              body: {
                markdown:
                  "---\nname: notice-review\ndescription: Check a notice.\n---\n\nCheck the delivery address.\n",
                resources: [],
                approvedNames: [],
              },
            }),
          ),
        idOf: (answer) =>
          typeof answer === "object" && answer !== null && "skill" in answer
            ? answerId(answer.skill)
            : undefined,
        stored: storedSkills,
        resourceType: AUDIT_RESOURCE_TYPE.AGENT_SKILL,
      });
    });
  });

  test("a note, whose repeat ends with the skill it was written on", async () => {
    await withPublishedSkill(async (fixture) => {
      const revisionId = await latestRevisionId(fixture);
      const send = async (key: string) =>
        await sendNote(fixture, revisionId, key);
      await expectOneRowPerKey({
        fixture,
        send,
        stored: storedNotes,
        resourceType: AUDIT_RESOURCE_TYPE.AGENT_SKILL_COMMENT,
      });

      await deleteSkill.handler(
        createTestHandlerContext<Parameters<typeof deleteSkill.handler>[0]>(
          fixture.context,
        ),
      );
      expect(unwrapStatus(await send("first-attempt"))).toMatchObject({
        code: 404,
      });
    });
  });

  test("a proposal", async () => {
    await withPublishedSkill(async (fixture) => {
      await expectOneRowPerKey({
        fixture,
        send: async (key) =>
          await createProposal.handler(
            createTestHandlerContext<
              Parameters<typeof createProposal.handler>[0]
            >({ ...fixture.context, ...keyed(key), body: {} }),
          ),
        stored: storedProposals,
        resourceType: AUDIT_RESOURCE_TYPE.AGENT_SKILL_PROPOSAL,
      });
    });
  });

  test("a proposal written from notes, which asks the model once per key", async () => {
    const answer = answeringModel();
    restoreModel = () => answer.mockRestore();
    await withPublishedSkill(async (fixture) => {
      await sendNote(fixture, await latestRevisionId(fixture), "the-note");
      await expectOneRowPerKey({
        fixture,
        send: async (key) =>
          await createFromComments.handler(
            createTestHandlerContext<
              Parameters<typeof createFromComments.handler>[0]
            >({
              ...askingContext(fixture, "skills.propose-from-comments"),
              ...keyed(key),
              body: {},
            }),
          ),
        stored: storedProposals,
        resourceType: AUDIT_RESOURCE_TYPE.AGENT_SKILL_PROPOSAL,
      });
    });
    expect(answer).toHaveBeenCalledTimes(2);
  });

  test("suggested improvements, which ask the model once per key", async () => {
    const answer = answeringModel();
    restoreModel = () => answer.mockRestore();
    await withPublishedSkill(async (fixture) => {
      await expectOneRowPerKey({
        fixture,
        send: async (key) =>
          await suggestImprovements.handler(
            createTestHandlerContext<
              Parameters<typeof suggestImprovements.handler>[0]
            >({
              ...askingContext(fixture, "skills.suggest-improvements"),
              ...keyed(key),
              body: {},
            }),
          ),
        stored: storedProposals,
        resourceType: AUDIT_RESOURCE_TYPE.AGENT_SKILL_PROPOSAL,
      });
    });
    expect(answer).toHaveBeenCalledTimes(2);
  });
});
