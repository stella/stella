import { panic, Result } from "better-result";
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { and, eq, inArray } from "drizzle-orm";

import { STARTER_SKILLS } from "@stll/skills/starter-skills";

import type { SafeDb } from "@/api/db/safe-db";
import {
  agentSkillCitations,
  agentSkillProposals,
  agentSkillResources,
  agentSkills,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import { createSkillPackageTools } from "@/api/handlers/chat/tools/skill-package-tools";
import { locateLawCitations } from "@/api/handlers/legal-resolve/law";
import createSkill from "@/api/handlers/skills/create";
import createSkillFromBlueprint from "@/api/handlers/skills/from-blueprint/create";
import reviewSkillProposal from "@/api/handlers/skills/proposals/review";
import publishSkill from "@/api/handlers/skills/publish";
import createSkillResource from "@/api/handlers/skills/resources/create";
import deleteSkillResource from "@/api/handlers/skills/resources/delete";
import renameSkillResource from "@/api/handlers/skills/resources/rename";
import updateSkillResource from "@/api/handlers/skills/resources/update";
import uploadSkillResource from "@/api/handlers/skills/resources/upload";
import updateSkill from "@/api/handlers/skills/update";
import {
  NO_SKILL_BINDING_SCOPE,
  UNBOUND,
} from "@/api/lib/agent-skills/binding";
import { seedDefaultSkills } from "@/api/lib/agent-skills/default-skills";
import { noModelOfferedSkills } from "@/api/lib/agent-skills/invocation";
import { INSTALLED_SKILL_USE } from "@/api/lib/agent-skills/skill-publication";
import {
  type ActiveEditableSkillContext,
  createSkillTools,
} from "@/api/lib/agent-skills/skill-tools";
import type { AuditEvent } from "@/api/lib/audit-log";
import type { safeOutboundFetchBytes } from "@/api/lib/auth/authorized-outbound-fetch";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import * as lawReader from "@/api/lib/public-law-read-db";
import { installSkill } from "@/api/lib/skills/install";
import {
  createSkillPackageFetchContext,
  fetchSkillPackageFromUrl,
} from "@/api/lib/skills/skill-package";
import {
  handlerFailure,
  insertTestSkill,
  latestTestSkillRevisionId,
  skillBase,
  skillHandlerContext,
} from "@/api/tests/helpers/agent-skill-db";
import { seedSkillLawHistory } from "@/api/tests/helpers/skill-law-history";
import { asTestExecutable, asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  driverScopedDb,
  testTransaction,
  transactionScopedDb,
} from "@/api/tests/helpers/test-transaction";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import { prepareSkillCitations } from "./citations";
import { hashSkillPackageContent } from "./content-hash";

let testDb: TestDatabase;
let ids: TestIds;
let corpus: Awaited<ReturnType<typeof seedSkillLawHistory>>;

beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
  corpus = await seedSkillLawHistory(testDb);
});

afterAll(async () => {
  await testDb
    .delete(agentSkills)
    .where(
      and(
        eq(agentSkills.organizationId, ids.orgA),
        inArray(agentSkills.userId, [ids.userA1, ids.userA2]),
      ),
    );
  await corpus.cleanup();
  await releaseRlsFixture();
});

/** The hash of a stored skill, recomputed from scratch in this process. */
const freshContentHash = async (skillId: SafeId<"agentSkill">) => {
  const [skill] = await testDb
    .select({
      body: agentSkills.body,
      compatibility: agentSkills.compatibility,
      description: agentSkills.description,
      license: agentSkills.license,
      metadata: agentSkills.metadata,
      name: agentSkills.name,
      version: agentSkills.version,
    })
    .from(agentSkills)
    .where(eq(agentSkills.id, skillId));
  if (!skill) {
    return panic("skill under test is missing");
  }
  const resources = await testDb
    .select({
      content: agentSkillResources.content,
      path: agentSkillResources.path,
    })
    .from(agentSkillResources)
    .where(eq(agentSkillResources.skillId, skillId));
  return hashSkillPackageContent({ ...skill, resources });
};

const storedContentHash = async (skillId: SafeId<"agentSkill">) => {
  const [row] = await testDb
    .select({ contentHash: agentSkills.contentHash })
    .from(agentSkills)
    .where(eq(agentSkills.id, skillId));
  return row?.contentHash;
};

const expectFreshHash = async (skillId: SafeId<"agentSkill">) => {
  expect(await storedContentHash(skillId)).toBe(
    await freshContentHash(skillId),
  );
};

const context = <TContext>(
  _handler: (handlerContext: TContext) => unknown,
  fields: { body?: unknown; params?: unknown },
) =>
  skillHandlerContext<TContext>({
    testDb,
    organizationId: ids.orgA,
    userId: ids.userA1,
    ...fields,
  });

const expectOk = (result: unknown) => {
  expect(handlerFailure(result)).toBeNull();
};

const resultId = (result: unknown): SafeId<"agentSkill"> => {
  if (
    typeof result === "object" &&
    result !== null &&
    "id" in result &&
    typeof result.id === "string"
  ) {
    return toSafeId<"agentSkill">(result.id);
  }
  return panic(`Expected an id in ${JSON.stringify(result)}`);
};

const CITED_BODY = "Lhůta podle § 204/1 o. s. ř.";
const REPLACEMENT = "Další pravidlo podle § 204/2 OSŘ.";

const seedSkillWithResource = async () => {
  const skillId = await insertTestSkill(testDb, {
    organizationId: ids.orgA,
    userId: ids.userA1,
    body: CITED_BODY,
    publication: "unpublished",
  });
  const prepared = await prepareSkillCitations(
    CITED_BODY,
    transactionScopedDb(testDb),
  );
  expect(prepared.rows).toHaveLength(1);
  const revisionId = await latestTestSkillRevisionId(testDb, skillId);
  await testDb.insert(agentSkillCitations).values(
    prepared.rows.map((row) => ({
      ...row,
      organizationId: ids.orgA,
      skillId,
      revisionId,
    })),
  );
  expectOk(
    await createSkillResource.handler(
      context(createSkillResource.handler, {
        body: {
          expectedCopyVersion: await skillBase(testDb, skillId),
          path: "references/checklist.md",
          content: "Check one.",
        },
        params: { skillId },
      }),
    ),
  );
  return skillId;
};

const skillEditTools = async (skillId: SafeId<"agentSkill">) => {
  const editSnapshot: ActiveEditableSkillContext = {
    binding: UNBOUND,
    body: CITED_BODY,
    description: "Agent skill test fixture",
    displayName: "Fixture",
    documentedChatReads: [],
    editable: true,
    copyVersion: await skillBase(testDb, skillId),
    excludedChatTools: [],
    id: skillId,
    origin: "authored",
    requiredTools: [],
    resources: [{ path: "references/checklist.md" }],
    source: "installed",
    state: "draft",
    unpublishedChanges: false,
    toolName: "fixture",
    version: null,
  };
  return {
    ...createSkillTools({
      bindingScope: NO_SKILL_BINDING_SCOPE,
      activeSkillContext: editSnapshot,
      editSnapshot,
      organizationId: ids.orgA,
      recordAuditEvent: async () => undefined,
      safeDb: asTestRaw<SafeDb>(createSafeDb(testDb, [], ids.orgA, ids.userA1)),
      skills: noModelOfferedSkills(),
      userId: ids.userA1,
    }),
    ...packageTools(editSnapshot),
  };
};

const runSkillEditTool = async ({
  input,
  skillId,
  toolName,
}: {
  input: Record<string, string>;
  skillId: SafeId<"agentSkill">;
  toolName: string;
}) => {
  const tools: Record<string, unknown> = { ...(await skillEditTools(skillId)) };
  const tool = asTestExecutable<Record<string, string>, unknown>(
    tools[toolName],
  );
  if (tool?.execute === undefined) {
    panic(`Expected an executable ${toolName} tool`);
  }
  await tool.execute(input);
};

const packageTools = (editSnapshot: ActiveEditableSkillContext | null) =>
  createSkillPackageTools({
    editSnapshot,
    offer: { type: "every" },
    memberRole: sessionMemberRole("member"),
    organizationId: ids.orgA,
    recordAuditEvent: async () => undefined,
    safeDb: asTestRaw<SafeDb>(createSafeDb(testDb, [], ids.orgA, ids.userA1)),
    scopedDb: driverScopedDb(createScopedDb(testDb, [], ids.orgA, ids.userA1)),
    userId: ids.userA1,
  });
const savePackage = async (input: Record<string, unknown>) => {
  const tools = packageTools(null);
  const tool = asTestExecutable<Record<string, unknown>, { skillId?: unknown }>(
    tools.save_skill_package,
  );
  const output = await tool?.execute?.(input);
  return typeof output?.skillId === "string"
    ? toSafeId<"agentSkill">(output.skillId)
    : panic(`Expected a saved skill in ${JSON.stringify(output)}`);
};

// Every path that writes a skill's hashed content. Each case returns the skill
// it wrote so the invariant can be checked against a fresh computation.
const MUTATION_PATHS = {
  "skills.create": async () =>
    resultId(
      await createSkill.handler(
        context(createSkill.handler, {
          body: {
            scope: "private",
            name: "Created skill",
            description: "Created through the handler.",
            body: CITED_BODY,
          },
        }),
      ),
    ),
  "skills.from-blueprint.create": async () =>
    resultId(
      await createSkillFromBlueprint.handler(
        context(createSkillFromBlueprint.handler, {
          body: { blueprintId: "check-against-rules", scope: "private" },
        }),
      ),
    ),
  "membership default skills": async () => {
    await testDb.transaction(async (tx) => {
      await seedDefaultSkills({
        organizationId: ids.orgA,
        tx: testTransaction(tx),
        userId: ids.userA2,
      });
    });
    const [seeded] = await testDb
      .select({ id: agentSkills.id })
      .from(agentSkills)
      .where(
        and(
          eq(agentSkills.userId, ids.userA2),
          eq(agentSkills.slug, "summarize-default"),
        ),
      );
    return seeded?.id ?? panic("seeded skill is missing");
  },
  "skills.publish": async () => {
    const skillId = await seedSkillWithResource();
    const publish = async () => {
      expectOk(
        await publishSkill.handler(
          context(publishSkill.handler, {
            body: {
              conflict: "refuse",
              expectedCopyVersion: await skillBase(testDb, skillId),
            },
            params: { skillId },
          }),
        ),
      );
    };
    await publish();
    expectOk(
      await updateSkill.handler(
        context(updateSkill.handler, {
          body: {
            expectedCopyVersion: await skillBase(testDb, skillId),
            body: "Published instructions.",
          },
          params: { skillId },
        }),
      ),
    );
    await publish();
    return skillId;
  },
  "skills.update body": async () => {
    const skillId = await seedSkillWithResource();
    expectOk(
      await updateSkill.handler(
        context(updateSkill.handler, {
          body: {
            expectedCopyVersion: await skillBase(testDb, skillId),
            body: "Edited instructions.",
          },
          params: { skillId },
        }),
      ),
    );
    return skillId;
  },
  "skills.update metadata": async () => {
    const skillId = await seedSkillWithResource();
    expectOk(
      await updateSkill.handler(
        context(updateSkill.handler, {
          body: {
            expectedCopyVersion: await skillBase(testDb, skillId),
            name: "Renamed skill",
            description: "Edited description.",
            version: "2.0.0",
          },
          params: { skillId },
        }),
      ),
    );
    return skillId;
  },
  "skills.proposals.review": async () => {
    const skillId = await seedSkillWithResource();
    const proposalId = toSafeId<"agentSkillProposal">(Bun.randomUUIDv7());
    await testDb.insert(agentSkillProposals).values({
      id: proposalId,
      organizationId: ids.orgA,
      skillId,
      baseRevisionId: await latestTestSkillRevisionId(testDb, skillId),
      body: REPLACEMENT,
      status: "proposed",
      // Its author cannot accept it, so someone else wrote it.
      authorId: ids.userA2,
    });
    expectOk(
      await reviewSkillProposal.handler(
        context(reviewSkillProposal.handler, {
          body: { decision: "accepted" },
          params: { skillId, proposalId },
        }),
      ),
    );
    return skillId;
  },
  "skills.resources.create": seedSkillWithResource,
  "skills.resources.update": async () => {
    const skillId = await seedSkillWithResource();
    expectOk(
      await updateSkillResource.handler(
        context(updateSkillResource.handler, {
          body: {
            expectedCopyVersion: await skillBase(testDb, skillId),
            path: "references/checklist.md",
            content: "Check two.",
          },
          params: { skillId },
        }),
      ),
    );
    return skillId;
  },
  "skills.resources.rename": async () => {
    const skillId = await seedSkillWithResource();
    const renamed = await renameSkillResource.handler(
      context(renameSkillResource.handler, {
        body: {
          expectedCopyVersion: await skillBase(testDb, skillId),
          oldPath: "references/checklist.md",
          newPath: "references/renamed.md",
        },
        params: { skillId },
      }),
    );
    expectOk(renamed);
    expect(renamed).toMatchObject({
      path: "references/renamed.md",
      content: "Check one.",
      copyVersion: await skillBase(testDb, skillId),
    });
    return skillId;
  },
  "skills.resources.delete": async () => {
    const skillId = await seedSkillWithResource();
    expectOk(
      await deleteSkillResource.handler(
        context(deleteSkillResource.handler, {
          body: {
            expectedCopyVersion: await skillBase(testDb, skillId),
            path: "references/checklist.md",
          },
          params: { skillId },
        }),
      ),
    );
    return skillId;
  },
  "skills.resources.upload": async () => {
    const skillId = await seedSkillWithResource();
    expectOk(
      await uploadSkillResource.handler(
        context(uploadSkillResource.handler, {
          body: {
            expectedCopyVersion: await skillBase(testDb, skillId),
            path: "references/uploaded.md",
            file: new File(["Uploaded knowledge."], "uploaded.md", {
              type: "text/markdown",
            }),
          },
          params: { skillId },
        }),
      ),
    );
    return skillId;
  },
  "chat update-current-skill-body": async () => {
    const skillId = await seedSkillWithResource();
    await runSkillEditTool({
      skillId,
      toolName: "update-current-skill-body",
      input: { content: REPLACEMENT },
    });
    return skillId;
  },
  "chat update-current-skill-resource": async () => {
    const skillId = await seedSkillWithResource();
    await runSkillEditTool({
      skillId,
      toolName: "update-current-skill-resource",
      input: {
        path: "references/checklist.md",
        content: "Edited resource from chat.",
      },
    });
    return skillId;
  },
  "chat create-current-skill-resource": async () => {
    const skillId = await seedSkillWithResource();
    await runSkillEditTool({
      skillId,
      toolName: "create-current-skill-resource",
      input: { path: "references/from-chat.md", content: "Created from chat." },
    });
    return skillId;
  },
  "chat save_skill_package create": async () =>
    await savePackage({
      skillMd: `---\nname: hashed-package-${Bun.randomUUIDv7()}\ndescription: Hashed.\n---\n${CITED_BODY}`,
      resources: [{ path: "references/a.md", content: "A." }],
    }),
  "chat save_skill_package update": async () => {
    const skillId = await seedSkillWithResource();
    return await savePackage({
      expectedCopyVersion: await skillBase(testDb, skillId),
      skillId,
      skillMd: `---\nname: hashed-update\ndescription: Updated.\n---\n${REPLACEMENT}`,
      resources: [
        { path: "references/checklist.md", content: "Replaced." },
        { path: "references/added.md", content: "Added." },
      ],
    });
  },
} as const satisfies Record<string, () => Promise<SafeId<"agentSkill">>>;

describe("skill content hash", () => {
  test("membership seeding has no citations requiring external reads inside its transaction", () => {
    for (const skill of STARTER_SKILLS) {
      expect(locateLawCitations(skill.body)).toEqual([]);
    }
  });
  test.each(Object.entries(MUTATION_PATHS))(
    "%s keeps the hash and citations of the current content",
    async (_path, mutate) => {
      // Route the public reader to the same isolated corpus as this writer.
      const read = spyOn(lawReader, "publicLawReadDb").mockImplementation(
        transactionScopedDb(testDb),
      );
      try {
        const skillId = await mutate();
        await expectFreshHash(skillId);
        const [skill] = await testDb
          .select({ body: agentSkills.body })
          .from(agentSkills)
          .where(eq(agentSkills.id, skillId));
        const body = skill?.body ?? panic("Missing current body");
        const { rows } = await prepareSkillCitations(
          body,
          transactionScopedDb(testDb),
        );
        if (body.includes("§ 204/")) {
          expect(rows).toHaveLength(1);
        }
        const revisionId = await latestTestSkillRevisionId(testDb, skillId);
        const citations = await testDb
          .select()
          .from(agentSkillCitations)
          .where(eq(agentSkillCitations.skillId, skillId));
        expect(citations.map(({ id: _id, ...row }) => row)).toEqual(
          rows.map((row) => ({
            ...row,
            skillId,
            revisionId,
            organizationId: ids.orgA,
          })),
        );
      } finally {
        read.mockRestore();
      }
    },
  );

  test("a URL-imported skill edited locally no longer matches its upstream package", async () => {
    const name = `edited-upstream-${Bun.randomUUIDv7().slice(-12)}`;
    const source = `---\nname: ${name}\ndescription: Upstream package.\n---\n\nUpstream instructions.`;
    const serve: typeof safeOutboundFetchBytes = async () =>
      Result.ok({
        body: new TextEncoder().encode(source).buffer,
        headers: new Headers({ "content-type": "text/markdown" }),
        ok: true,
        status: 200,
      });
    const fetched = await fetchSkillPackageFromUrl(
      `https://skills.example/${name}/SKILL.md`,
      createSkillPackageFetchContext({
        fetchBytes: serve,
        limits: { deadlineAt: Date.now() + 30_000, maxRequests: 4 },
        permit: grantThirdPartyOutboundPermit(),
      }),
    );
    if (Result.isError(fetched)) {
      throw fetched.error;
    }
    const install = async () =>
      await installSkill({
        use: INSTALLED_SKILL_USE,
        memberRole: sessionMemberRole("owner"),
        origin: "url",
        parsed: fetched.value,
        recordAuditEvent: async () => undefined,
        safeDb: asTestRaw<SafeDb>(
          createSafeDb(testDb, [], ids.orgA, ids.userA1),
        ),
        scope: "private",
        session: { activeOrganizationId: ids.orgA },
        user: { id: ids.userA1 },
      });

    const installed = await install();
    if (Result.isError(installed)) {
      throw installed.error;
    }
    const skillId = installed.value.id;
    await expectFreshHash(skillId);
    expectOk(
      await createSkillResource.handler(
        context(createSkillResource.handler, {
          body: {
            expectedCopyVersion: await skillBase(testDb, skillId),
            path: "references/local.md",
            content: "Local addition.",
          },
          params: { skillId },
        }),
      ),
    );
    expectOk(
      await publishSkill.handler(
        context(publishSkill.handler, {
          body: {
            conflict: "refuse",
            expectedCopyVersion: await skillBase(testDb, skillId),
          },
          params: { skillId },
        }),
      ),
    );

    const reimported = await install();

    expect(Result.isError(reimported)).toBe(true);
    if (Result.isError(reimported)) {
      expect(reimported.error.status).toBe(409);
    }
  });
});

test("a stale resource edit preserves the first writer's file", async () => {
  const skillId = await seedSkillWithResource();
  const expectedCopyVersion = await skillBase(testDb, skillId);
  const path = "references/checklist.md";
  const write = async (content: string) =>
    updateSkillResource.handler(
      context(updateSkillResource.handler, {
        params: { skillId },
        body: { path, content, expectedCopyVersion },
      }),
    );
  expectOk(await write("First revision."));
  expect(handlerFailure(await write("Second revision."))).toMatchObject({
    code: 409,
    refusal: "version_conflict",
  });
  const params = { skillId };
  const staleWrites = [
    await createSkillResource.handler(
      context(createSkillResource.handler, {
        params,
        body: {
          expectedCopyVersion,
          path,
          content: "Outline.",
        },
      }),
    ),
    await renameSkillResource.handler(
      context(renameSkillResource.handler, {
        params,
        body: {
          expectedCopyVersion,
          oldPath: "references/gone.md",
          newPath: "references/terms.md",
        },
      }),
    ),
    await deleteSkillResource.handler(
      context(deleteSkillResource.handler, {
        params,
        body: { expectedCopyVersion, path: "references/gone.md" },
      }),
    ),
    await uploadSkillResource.handler(
      context(uploadSkillResource.handler, {
        params,
        body: {
          expectedCopyVersion,
          path,
          file: new File(["Terms."], "terms.md", { type: "text/markdown" }),
        },
      }),
    ),
  ];
  for (const result of staleWrites) {
    expect(handlerFailure(result)).toMatchObject({
      code: 409,
      refusal: "version_conflict",
    });
  }
  const files = await testDb
    .select({
      path: agentSkillResources.path,
      content: agentSkillResources.content,
    })
    .from(agentSkillResources)
    .where(eq(agentSkillResources.skillId, skillId));
  expect(files).toEqual([{ path, content: "First revision." }]);
});

test("a chat turn advances its own snapshot and refuses edits after an external write", async () => {
  const skillId = await seedSkillWithResource();
  const tools: Record<string, unknown> = await skillEditTools(skillId);
  const tool = asTestExecutable<Record<string, string>, unknown>(
    tools["update-current-skill-body"],
  );
  const execute =
    tool?.execute ?? panic("Expected the current skill body tool");
  await execute({ content: "First draft." });
  const save =
    asTestExecutable<Record<string, unknown>, unknown>(
      tools["save_skill_package"],
    )?.execute ?? panic("Expected package tool");
  const change = {
    skillId,
    resources: [{ path: "references/checklist.md", content: "From package." }],
  };
  await save(change);
  await execute({ content: "Second draft." });
  const expectedCopyVersion = await skillBase(testDb, skillId);
  expectOk(
    await updateSkill.handler(
      context(updateSkill.handler, {
        params: { skillId },
        body: { body: "External edit.", expectedCopyVersion },
      }),
    ),
  );
  expect((await Result.tryPromise(async () => save(change))).isErr()).toBe(
    true,
  );
  const stale = await Result.tryPromise(async () =>
    execute({ content: "Third draft." }),
  );
  expect(stale).toMatchObject({ error: { cause: { kind: "invalid-input" } } });
  const [skill] = await testDb
    .select({ body: agentSkills.body })
    .from(agentSkills)
    .where(eq(agentSkills.id, skillId));
  expect(skill?.body).toBe("External edit.");
});

test("resource batches move linked files under one base and refuse partial moves and deletes", async () => {
  const skillId = await insertTestSkill(testDb, {
    organizationId: ids.orgA,
    userId: ids.userA1,
    scope: "team",
    body: "Read `src/a.md` and [terms](src/b.md).\n",
    // Its editors change the files of a skill nobody published in place.
    publication: "unpublished",
  });
  const params = { skillId };
  const rows = await testDb
    .insert(agentSkillResources)
    .values(
      [
        { path: "src/a.md", content: "[terms](b.md) [index](../index.md)" },
        { path: "src/b.md", content: "Terms." },
        { path: "index.md", content: "[check](src/a.md)" },
      ].map((file) => ({
        ...file,
        skillId,
        organizationId: ids.orgA,
        sizeBytes: file.content.length,
      })),
    )
    .returning({ id: agentSkillResources.id, path: agentSkillResources.path });
  const snapshot = () =>
    testDb
      .select({
        id: agentSkillResources.id,
        path: agentSkillResources.path,
        content: agentSkillResources.content,
      })
      .from(agentSkillResources)
      .where(eq(agentSkillResources.skillId, skillId))
      .orderBy(agentSkillResources.path);
  const original = await snapshot();
  const expectedCopyVersion = await skillBase(testDb, skillId);
  const moves = [
    { oldPath: "src/a.md", newPath: "nested/docs/a.md" },
    { oldPath: "src/b.md", newPath: "terms.md" },
  ];
  const auditEvents: AuditEvent[] = [];
  const move = async (
    batch: typeof moves,
    role: "owner" | "member" = "owner",
  ) =>
    renameSkillResource.handler(
      skillHandlerContext<Parameters<typeof renameSkillResource.handler>[0]>({
        testDb,
        auditEvents,
        organizationId: ids.orgA,
        userId: role === "owner" ? ids.userAdmin : ids.userA2,
        role,
        params,
        body: { expectedCopyVersion, moves: batch },
      }),
    );
  expect(handlerFailure(await move(moves, "member"))).toMatchObject({
    code: 404,
    message: "Skill not found",
  });
  expect(
    handlerFailure(
      await move([
        ...moves.slice(0, 1),
        { oldPath: "src/b.md", newPath: "index.md" },
      ]),
    ),
  ).toMatchObject({ code: 409 });
  expect(
    handlerFailure(
      await move([
        ...moves.slice(0, 1),
        { oldPath: "missing.md", newPath: "terms.md" },
      ]),
    ),
  ).toMatchObject({ code: 404 });
  // An import ignores these paths, so the exported skill would lose the file.
  for (const newPath of ["__MACOSX/a.md", "docs/._a.md", "docs/Thumbs.db"]) {
    expect(
      handlerFailure(await move([{ oldPath: "src/a.md", newPath }])),
    ).toMatchObject({ code: 400 });
  }
  expect(await snapshot()).toEqual(original);
  expect(auditEvents).toHaveLength(0);

  const result = await move(moves);
  expectOk(result);
  const nextBody = "Read `nested/docs/a.md` and [terms](terms.md).";
  expect(result).toMatchObject({ rewrites: { body: nextBody } });
  expect(
    await testDb
      .select({ body: agentSkills.body })
      .from(agentSkills)
      .where(eq(agentSkills.id, skillId)),
  ).toEqual([{ body: nextBody }]);
  const after = await snapshot();
  const originalId = (name: string) =>
    rows.find(({ path }) => path === name)?.id ??
    panic("Missing original file");
  expect(after).toEqual([
    {
      id: originalId("index.md"),
      path: "index.md",
      content: "[check](nested/docs/a.md)",
    },
    {
      id: originalId("src/a.md"),
      path: "nested/docs/a.md",
      content: "[terms](../../terms.md) [index](../../index.md)",
    },
    {
      id: originalId("src/b.md"),
      path: "terms.md",
      content: "Terms.",
    },
  ]);
  expect(auditEvents).toHaveLength(3);
  expect(auditEvents.slice(1)).toMatchObject(
    moves.map(({ oldPath, newPath }) => ({
      resourceId: skillId,
      changes: { resource: { old: { path: oldPath }, new: { path: newPath } } },
      metadata: { oldPath, newPath },
    })),
  );
  await expectFreshHash(skillId);
  expect(handlerFailure(await move(moves))).toMatchObject({
    code: 409,
    refusal: "version_conflict",
  });
  expect(auditEvents).toHaveLength(3);

  const current = await skillBase(testDb, skillId);
  const remove = async (
    paths: string[],
    role: "owner" | "member" = "owner",
    base = current,
  ) =>
    deleteSkillResource.handler(
      skillHandlerContext<Parameters<typeof deleteSkillResource.handler>[0]>({
        organizationId: ids.orgA,
        testDb,
        auditEvents,
        role,
        userId: role === "owner" ? ids.userAdmin : ids.userA2,
        params,
        body: { expectedCopyVersion: base, paths },
      }),
    );
  const deleting = ["nested/docs/a.md", "terms.md"];
  expect(handlerFailure(await remove(["terms.md", "terms.md"]))).toMatchObject({
    code: 400,
  });
  expect(handlerFailure(await remove(deleting, "member"))).toMatchObject({
    code: 404,
    message: "Skill not found",
  });
  expect(
    handlerFailure(await remove(deleting, "owner", expectedCopyVersion)),
  ).toMatchObject({
    code: 409,
    refusal: "version_conflict",
  });
  expect(
    handlerFailure(await remove(["nested/docs/a.md", "missing.md"])),
  ).toMatchObject({ code: 404 });
  expect(await snapshot()).toEqual(after);
  expect(auditEvents).toHaveLength(3);
  expectOk(await remove(deleting));
  expect(auditEvents).toHaveLength(3 + deleting.length);
  expect(
    new Set(auditEvents.slice(3).map((event) => event.metadata?.["path"])),
  ).toEqual(new Set(deleting));
  expect(await snapshot()).toEqual(after.slice(0, 1));
  await expectFreshHash(skillId);
});
