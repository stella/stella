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
import { renderSkillFile } from "@/api/lib/agent-skills/skill-file";
import {
  type ActiveEditableSkillContext,
  createSkillTools,
} from "@/api/lib/agent-skills/skill-tools";
import { AUDIT_ACTION, type AuditEvent } from "@/api/lib/audit-log";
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
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import {
  decideFileProposal,
  proposedSkillSaveId,
  seedSkillForFileReview,
} from "@/api/tests/helpers/skill-file-proposal";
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
          expectedUpdatedAt: await skillBase(testDb, skillId),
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
    updatedAt: await skillBase(testDb, skillId),
    excludedChatTools: [],
    id: skillId,
    origin: "authored",
    requiredTools: [],
    resources: [{ path: "references/checklist.md" }],
    source: "installed",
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

const packageTools = (
  editSnapshot: ActiveEditableSkillContext | null,
  auditEvents: AuditEvent[] = [],
) =>
  createSkillPackageTools({
    editSnapshot,
    offer: { type: "every" },
    memberRole: sessionMemberRole("member"),
    organizationId: ids.orgA,
    recordAuditEvent: auditRecorderDouble((events) => {
      auditEvents.push(...events);
    }),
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
  "skills.update body": async () => {
    const skillId = await seedSkillWithResource();
    expectOk(
      await updateSkill.handler(
        context(updateSkill.handler, {
          body: {
            expectedUpdatedAt: await skillBase(testDb, skillId),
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
            expectedUpdatedAt: await skillBase(testDb, skillId),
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
            expectedUpdatedAt: await skillBase(testDb, skillId),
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
          expectedUpdatedAt: await skillBase(testDb, skillId),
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
      updatedAt: new Date(await skillBase(testDb, skillId)),
    });
    return skillId;
  },
  "skills.resources.delete": async () => {
    const skillId = await seedSkillWithResource();
    expectOk(
      await deleteSkillResource.handler(
        context(deleteSkillResource.handler, {
          body: {
            expectedUpdatedAt: await skillBase(testDb, skillId),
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
            expectedUpdatedAt: await skillBase(testDb, skillId),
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
            expectedUpdatedAt: await skillBase(testDb, skillId),
            path: "references/local.md",
            content: "Local addition.",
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
  const expectedUpdatedAt = await skillBase(testDb, skillId);
  const path = "references/checklist.md";
  const write = async (content: string) =>
    updateSkillResource.handler(
      context(updateSkillResource.handler, {
        params: { skillId },
        body: { path, content, expectedUpdatedAt },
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
          expectedUpdatedAt,
          path,
          content: "Outline.",
        },
      }),
    ),
    await renameSkillResource.handler(
      context(renameSkillResource.handler, {
        params,
        body: {
          expectedUpdatedAt,
          oldPath: "references/gone.md",
          newPath: "references/terms.md",
        },
      }),
    ),
    await deleteSkillResource.handler(
      context(deleteSkillResource.handler, {
        params,
        body: { expectedUpdatedAt, path: "references/gone.md" },
      }),
    ),
    await uploadSkillResource.handler(
      context(uploadSkillResource.handler, {
        params,
        body: {
          expectedUpdatedAt,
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
  const expectedUpdatedAt = await skillBase(testDb, skillId);
  expectOk(
    await updateSkill.handler(
      context(updateSkill.handler, {
        params: { skillId },
        body: { body: "External edit.", expectedUpdatedAt },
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

test("file edits wait for another admin, and a competing file proposal cannot overwrite a reviewed change", async () => {
  const skillId = await seedSkillForFileReview(testDb, ids);
  const params = { skillId };
  const files = async () =>
    await testDb
      .select({
        id: agentSkillResources.id,
        path: agentSkillResources.path,
        content: agentSkillResources.content,
      })
      .from(agentSkillResources)
      .where(eq(agentSkillResources.skillId, skillId));
  const accept = async (result: unknown) => {
    expectOk(
      await decideFileProposal(
        testDb,
        ids,
        skillId,
        proposedSkillSaveId(result),
        "accepted",
      ),
    );
    await expectFreshHash(skillId);
  };
  const path = "references/draft.md";
  const created = await createSkillResource.handler(
    context(createSkillResource.handler, {
      params,
      body: {
        path,
        content: "First",
        expectedUpdatedAt: await skillBase(testDb, skillId),
      },
    }),
  );
  expect(await files()).toEqual([]);
  await accept(created);
  const file = (await files()).at(0) ?? panic("Expected the accepted file");
  expect(created).toMatchObject({ id: file.id });
  expect(file).toMatchObject({ path, content: "First" });

  const expectedUpdatedAt = await skillBase(testDb, skillId);
  const update = async (content: string) =>
    await updateSkillResource.handler(
      context(updateSkillResource.handler, {
        params,
        body: { path, content, expectedUpdatedAt },
      }),
    );
  const edited = await update("Second");
  const sibling = await update("Competing change");
  expect(await skillBase(testDb, skillId)).toBe(expectedUpdatedAt);
  expect(await files()).toEqual([file]);
  await accept(edited);
  const stale = await decideFileProposal(
    testDb,
    ids,
    skillId,
    proposedSkillSaveId(sibling),
    "accepted",
  );
  expect(handlerFailure(stale)?.code).toBe(409);

  const newPath = "references/approved.md";
  const renamed = await renameSkillResource.handler(
    context(renameSkillResource.handler, {
      params,
      body: {
        oldPath: path,
        newPath,
        expectedUpdatedAt: await skillBase(testDb, skillId),
      },
    }),
  );
  expect(await files()).toEqual([{ ...file, content: "Second" }]);
  await accept(renamed);
  const removed = await deleteSkillResource.handler(
    context(deleteSkillResource.handler, {
      params,
      body: {
        path: newPath,
        expectedUpdatedAt: await skillBase(testDb, skillId),
      },
    }),
  );
  expect(await files()).toEqual([
    { ...file, path: newPath, content: "Second" },
  ]);
  await accept(removed);
  expect(await files()).toEqual([]);
});

test("chat proposes instructions and files while applying the package invocation immediately", async () => {
  const skillId = await seedSkillForFileReview(testDb, ids);
  const path = "references/checklist.md";
  const initial = await createSkillResource.handler(
    context(createSkillResource.handler, {
      params: { skillId },
      body: {
        path,
        content: "Initial",
        expectedUpdatedAt: await skillBase(testDb, skillId),
      },
    }),
  );
  expectOk(
    await decideFileProposal(
      testDb,
      ids,
      skillId,
      proposedSkillSaveId(initial),
      "accepted",
    ),
  );
  const before = await skillBase(testDb, skillId);
  const tools: Record<string, unknown> = await skillEditTools(skillId);
  const propose = async (name: string, input: Record<string, unknown>) => {
    const tool = asTestExecutable<Record<string, unknown>, unknown>(
      tools[name],
    );
    const result = await tool?.execute?.(input);
    expect(result).toMatchObject({ status: "proposed" });
    return proposedSkillSaveId(result);
  };
  await propose("update-current-skill-body", { content: "From chat." });
  await propose("update-current-skill-resource", {
    path,
    content: "Updated from chat.",
  });
  await propose("create-current-skill-resource", {
    path: "references/new.md",
    content: "New.",
  });
  expect(await skillBase(testDb, skillId)).toBe(before);
  const proposalId = await propose("save_skill_package", {
    skillId,
    skillMd:
      "---\nname: packaged\ndescription: New description.\ndisable-model-invocation: true\n---\nNew body.",
    resources: [{ path: "references/new.md", content: "Reviewed." }],
    deletePaths: [path],
  });
  expect(await skillBase(testDb, skillId)).not.toBe(before);
  const [pending] = await testDb
    .select()
    .from(agentSkills)
    .where(eq(agentSkills.id, skillId));
  expect(pending).toMatchObject({
    body: "Original instructions.",
    invocation: "manual",
  });
  await expectFreshHash(skillId);
  expectOk(
    await decideFileProposal(testDb, ids, skillId, proposalId, "accepted"),
  );
  const [skill] = await testDb
    .select()
    .from(agentSkills)
    .where(eq(agentSkills.id, skillId));
  expect(skill).toMatchObject({
    body: "New body.",
    name: "packaged",
    description: "New description.",
  });
  const files = await testDb
    .select({
      path: agentSkillResources.path,
      content: agentSkillResources.content,
    })
    .from(agentSkillResources)
    .where(eq(agentSkillResources.skillId, skillId));
  expect(files).toEqual([{ path: "references/new.md", content: "Reviewed." }]);
  await expectFreshHash(skillId);
});

test("protected package saves skip identical files and propose only changed metadata", async () => {
  const skillId = await seedSkillForFileReview(testDb, ids);
  const resource = { path: "references/checklist.md", content: "Check one." };
  await testDb.insert(agentSkillResources).values({
    organizationId: ids.orgA,
    skillId,
    ...resource,
    sizeBytes: Buffer.byteLength(resource.content),
  });
  const [skill] = await testDb
    .select()
    .from(agentSkills)
    .where(eq(agentSkills.id, skillId));
  if (!skill) {
    panic("Expected a skill");
  }
  const auditEvents: AuditEvent[] = [];
  const save =
    asTestExecutable<Record<string, unknown>, unknown>(
      packageTools(null, auditEvents).save_skill_package,
    )?.execute ?? panic("Expected the package tool");
  const invocationOnly = {
    skillId,
    skillMd: renderSkillFile({ ...skill, invocation: "manual" }),
    resources: [resource],
  };
  expect(await save(invocationOnly)).toMatchObject({
    status: "saved",
    updated: [],
  });
  const base = await skillBase(testDb, skillId);
  expect(base).not.toBe(skill.updatedAt.toISOString());
  expect(await save(invocationOnly)).toMatchObject({
    status: "saved",
    updated: [],
  });
  expect(await skillBase(testDb, skillId)).toBe(base);
  expect(auditEvents).toMatchObject([
    {
      action: AUDIT_ACTION.UPDATE,
      changes: { invocation: { old: "auto", new: "manual" } },
    },
  ]);
  expect(
    await testDb.$count(
      agentSkillProposals,
      eq(agentSkillProposals.skillId, skillId),
    ),
  ).toBe(0);
  const proposalId = proposedSkillSaveId(
    await save({
      ...invocationOnly,
      skillMd: renderSkillFile({
        ...skill,
        invocation: "manual",
        description: "New description.",
      }),
    }),
  );
  const [proposal] = await testDb
    .select()
    .from(agentSkillProposals)
    .where(eq(agentSkillProposals.id, proposalId));
  expect(proposal?.fields).toEqual({ description: "New description." });
  expect(proposal?.files).toBeNull();
  expect(await skillBase(testDb, skillId)).toBe(base);
});
