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
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import * as catalogueSource from "@/api/handlers/catalogue/catalogue-skill-package";
import installCatalogueSkill from "@/api/handlers/catalogue/install";
import createComment from "@/api/handlers/skills/comments/create";
import createSkill from "@/api/handlers/skills/create";
import deleteSkill from "@/api/handlers/skills/delete";
import saveDraft from "@/api/handlers/skills/drafts/save";
import createFromBlueprint from "@/api/handlers/skills/from-blueprint/create";
import createProposal from "@/api/handlers/skills/proposals/create";
import createFromComments from "@/api/handlers/skills/proposals/from-comments/create";
import suggestImprovements from "@/api/handlers/skills/proposals/suggest-improvements/create";
import uploadSkill from "@/api/handlers/skills/upload";
import { unwrapStatus } from "@/api/http/status";
import { INSTALLED_SKILL_USE } from "@/api/lib/agent-skills/skill-publication";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import * as model from "@/api/lib/tanstack-ai-generate";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testModelAdmission } from "@/api/tests/helpers/model-dispatch-admission";
import { wireOrgAIConfig } from "@/api/tests/helpers/provider-wire-contract";
import { withSkillEditWorkflow } from "@/api/tests/helpers/skill-edit-workflow";
import {
  NOTICE_SKILL,
  NOTICE_SKILL_SOURCE,
} from "@/api/tests/helpers/skill-library-workflow";
import { verifyStoredResponse } from "@/api/tests/helpers/write-workflow";
import { seedSkillExportScaling } from "@/api/tests/read-scaling/skill-export";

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

const keyed = (key: string, path = "") => ({
  route: `/v1/skills${path}`,
  request: new Request(`https://example.test/v1/skills${path}`, {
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
      ...keyed(key, "/:skillId/comments"),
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
              ...keyed(key, "/from-blueprint"),
              body: { scope: "private", blueprintId: BLUEPRINTS[0].id },
            }),
          ),
        stored: storedSkills,
        resourceType: AUDIT_RESOURCE_TYPE.AGENT_SKILL,
      });
    });
  });

  test("an uploaded skill, whose repeat adds no copy beside it", async () => {
    await withPublishedSkill(async (fixture) => {
      await expectOneRowPerKey({
        fixture,
        send: async (key) =>
          await uploadSkill.handler(
            createTestHandlerContext<Parameters<typeof uploadSkill.handler>[0]>(
              {
                ...fixture.context,
                ...keyed(key, "/upload"),
                body: {
                  scope: "private",
                  file: new File(
                    [
                      "---\nname: filing-review\ndescription: Review a filing.\n---\n\nCheck the deadline.\n",
                    ],
                    "SKILL.md",
                    { type: "text/markdown" },
                  ),
                },
              },
            ),
          ),
        stored: storedSkills,
        resourceType: AUDIT_RESOURCE_TYPE.AGENT_SKILL,
      });
    });
  });

  test("a catalogue skill, whose repeat is not told that the skill is there", async () => {
    const slug = NOTICE_SKILL.name;
    const fetched = spyOn(
      catalogueSource,
      "resolveCatalogueSkillPackage",
    ).mockImplementation(
      async () =>
        await Promise.resolve(
          catalogueSource
            .parseInTreeCatalogueSkill({
              body: NOTICE_SKILL_SOURCE,
              resourceFiles: [],
              slug,
            })
            .map((parsed) => ({ installSlug: slug, package: parsed })),
        ),
    );
    try {
      await withPublishedSkill(async (fixture) => {
        const before = await storedSkills(fixture);
        const send = async (key: string) =>
          await installCatalogueSkill.handler(
            createTestHandlerContext<
              Parameters<typeof installCatalogueSkill.handler>[0]
            >({
              ...fixture.context,
              ...keyed(key),
              route: "/v1/catalogue/install-skill",
              body: { scope: "private", slug },
            }),
          );
        const { value } = unwrapStatus(await send("first-attempt"));
        expect(value).toMatchObject({ slug });
        await verifyStoredResponse(await send("first-attempt"), { value });
        expect(fetched).toHaveBeenCalledTimes(1);
        expect(await storedSkills(fixture)).toHaveLength(before.length + 1);

        // Another request for the same skill still learns that it is there.
        expect(unwrapStatus(await send("second-intent"))).toMatchObject({
          code: 409,
        });
        expect(await storedSkills(fixture)).toHaveLength(before.length + 1);
      });
    } finally {
      fetched.mockRestore();
    }
  });

  test("a reviewed draft from a chat", async () => {
    await withPublishedSkill(async (fixture) => {
      await expectOneRowPerKey({
        fixture,
        send: async (key) =>
          await saveDraft.handler(
            createTestHandlerContext<Parameters<typeof saveDraft.handler>[0]>({
              ...fixture.context,
              ...keyed(key, "/save-draft"),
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

  test("a draft back for review stores nothing, so its repeat is checked again", async () => {
    await withPublishedSkill(async (fixture) => {
      const before = await storedSkills(fixture);
      const review = async (approvedNames: string[]) =>
        unwrapStatus(
          await saveDraft.handler(
            createTestHandlerContext<Parameters<typeof saveDraft.handler>[0]>({
              ...fixture.context,
              ...keyed("reviewed-draft", "/save-draft"),
              body: {
                markdown:
                  "---\nname: notice-review\ndescription: Check a notice.\n---\n\nSend the notice to Example Holding s.r.o. first.\n",
                resources: [],
                approvedNames,
              },
            }),
          ),
        ).value;
      const first = await review([]);
      expect(first).toMatchObject({ type: "review" });
      // A stored answer would come back as a Response.
      expect(await review([])).toEqual(first);
      expect(await storedSkills(fixture)).toEqual(before);
    });
  });

  test("a skill for a matter, whose repeat ends with access to the matter", async () => {
    await withGatedTestClients(
      process.env["DATABASE_URL"] ?? panic("DATABASE_URL required"),
      async ({ openClient }) => {
        const { db } = openClient();
        const seed = await seedSkillExportScaling(db, 1);
        try {
          const { organizationId, userId } = seed;
          const workspaceId = createSafeId<"workspace">();
          await db.insert(workspaces).values({
            id: workspaceId,
            organizationId,
            name: "Notice matter",
            reference: `NM-${workspaceId.slice(-6)}`,
            status: "active",
          });
          await db.insert(workspaceMembers).values({
            id: createSafeId<"workspaceMember">(),
            workspaceId,
            userId,
          });
          const rlsDb = markRlsDatabase(db);
          const contextFor = (matters: SafeId<"workspace">[]) => ({
            audit: seed.recordAuditEvent,
            memberRole: sessionMemberRole("member"),
            safeDb: createSafeDb(rlsDb, matters, organizationId, userId),
            scopedDb: createScopedDb(rlsDb, matters, organizationId, userId),
            session: { activeOrganizationId: organizationId },
            user: { id: userId },
          });
          const creates = [
            {
              key: "authored",
              send: async (matters: SafeId<"workspace">[]) =>
                await createSkill.handler(
                  createTestHandlerContext<
                    Parameters<typeof createSkill.handler>[0]
                  >({
                    ...contextFor(matters),
                    ...keyed("authored"),
                    body: {
                      scope: "team",
                      name: "Notice review",
                      description: "Check a notice before it is served.",
                      body: "Check the delivery address.",
                      boundWorkspaceId: workspaceId,
                    },
                  }),
                ),
            },
            {
              key: "from-blueprint",
              send: async (matters: SafeId<"workspace">[]) =>
                await createFromBlueprint.handler(
                  createTestHandlerContext<
                    Parameters<typeof createFromBlueprint.handler>[0]
                  >({
                    ...contextFor(matters),
                    ...keyed("from-blueprint", "/from-blueprint"),
                    body: {
                      scope: "team",
                      blueprintId: BLUEPRINTS[0].id,
                      boundWorkspaceId: workspaceId,
                    },
                  }),
                ),
            },
          ];
          for (const { key, send } of creates) {
            const { code = 200, value } = unwrapStatus(
              await send([workspaceId]),
            );
            expect({ key, code, value }).toMatchObject({ code: 200 });
            await verifyStoredResponse(await send([workspaceId]), { value });
          }
          await db
            .delete(workspaceMembers)
            .where(eq(workspaceMembers.workspaceId, workspaceId));
          for (const { key, send } of creates) {
            expect({ key, ...unwrapStatus(await send([])) }).toMatchObject({
              key,
              code: 404,
            });
          }
        } finally {
          await seed.cleanup();
        }
      },
    );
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
            >({
              ...fixture.context,
              ...keyed(key, "/:skillId/proposals"),
              body: {},
            }),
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
              ...keyed(key, "/:skillId/proposals/from-comments"),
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
              ...keyed(key, "/:skillId/proposals/suggest-improvements"),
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
