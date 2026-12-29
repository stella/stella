import { panic } from "better-result";
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";
import { BLUEPRINTS } from "@stll/skills";

import { member } from "@/api/db/auth-schema";
import {
  agentSkills,
  clauseCategories,
  clauses,
  contacts,
  DEFAULT_TIME_EDIT_WINDOW_DAYS,
  documentReviewReferencePassages,
  documentReviewRuns,
  playbookDefinitions,
  requestIdempotencyReceipts,
  savedSearches,
  timeEntries,
  workspaceMembers,
} from "@/api/db/schema";
import * as catalogueSource from "@/api/handlers/catalogue/catalogue-skill-package";
import installCatalogueSkill from "@/api/handlers/catalogue/install";
import createClause from "@/api/handlers/clauses/create";
import createContact from "@/api/handlers/contacts/create";
import createPlaybook from "@/api/handlers/playbooks/create";
import createPlaybookFromRun from "@/api/handlers/playbooks/from-run/create";
import createSavedSearch from "@/api/handlers/saved-searches/create";
import createSkill from "@/api/handlers/skills/create";
import saveSkillDraft from "@/api/handlers/skills/drafts/save";
import createFromBlueprint from "@/api/handlers/skills/from-blueprint/create";
import uploadSkill from "@/api/handlers/skills/upload";
import createInternalTime from "@/api/handlers/time-entries/internal/create";
import { HttpStatusResponse } from "@/api/http/status";
import type { AccessibleWorkspace } from "@/api/lib/auth/accessible-workspace";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import type {
  PlaybookPositions,
  PositionSource,
} from "@/api/lib/workflow/playbook-positions";
import { createTestOrgAISettingsGetter } from "@/api/tests/helpers/handler-context";
import { billingActors, rlsActors } from "@/api/tests/helpers/rls-actors";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestDatabase } from "@/api/tests/security/test-utils";

let fixture: Awaited<ReturnType<typeof getRlsFixture>>;

/** A lawyer who works on both of the organization's matters. */
const twoMatters = async () => {
  const actors = await rlsActors(fixture);
  const { ids, people, request, testDb } = actors;
  const { userId } = people.lawyer;
  let open: AccessibleWorkspace[] = [ids.wsA1, ids.wsA2].map((id) => ({
    id,
    status: WORKSPACE_STATUS.active,
  }));
  await testDb
    .insert(workspaceMembers)
    .values(open.map(({ id }) => ({ workspaceId: id, userId })))
    .onConflictDoNothing();
  const leave = async (workspaceId: SafeId<"workspace">) => {
    open = open.filter(({ id }) => id !== workspaceId);
    await testDb
      .delete(workspaceMembers)
      .where(
        and(
          eq(workspaceMembers.workspaceId, workspaceId),
          eq(workspaceMembers.userId, userId),
        ),
      );
  };
  const archive = async (workspaceId: SafeId<"workspace">) => {
    open = open.map((matter) =>
      matter.id === workspaceId
        ? { id: matter.id, status: WORKSPACE_STATUS.archived }
        : matter,
    );
    await Promise.resolve();
  };
  const access = {
    getActiveWorkspaceIds: async () =>
      await Promise.resolve(
        open.flatMap(({ id, status }) =>
          status === WORKSPACE_STATUS.active ? [id] : [],
        ),
      ),
    getWorkspaceAccess: async (workspaceId: SafeId<"workspace">) =>
      await Promise.resolve(open.find(({ id }) => id === workspaceId) ?? null),
  };
  return { access, archive, ids, leave, request, testDb };
};

type Repeated<Input extends { request: Request }> = {
  subject: { handler: (input: Input) => unknown };
  input: () => Input;
  /** Ends the access the request depends on. */
  close: () => Promise<void>;
  testDb: TestDatabase;
  stored: () => Promise<number>;
  refusal: { code: number; message: string };
};

/**
 * One key gives one answer while the request's sources are open, and the
 * handler's refusal after: for the stored answer, for one still pending and
 * for a key never used.
 */
const expectAnswerFollowsAccess = async <Input extends { request: Request }>({
  subject,
  input,
  close,
  testDb,
  stored,
  refusal,
}: Repeated<Input>) => {
  const key = Bun.randomUUIDv7();
  const send = async (submission: string) => {
    const sent = input();
    sent.request.headers.set("Idempotency-Key", submission);
    return await subject.handler(sent);
  };
  const before = await stored();
  const created = await send(key);
  expect(created).toHaveProperty("id");
  const repeated = await send(key);
  if (!(repeated instanceof Response)) {
    panic("The repeated request must answer from its receipt");
  }
  expect(await repeated.json()).toHaveProperty(
    "id",
    v.parse(v.object({ id: v.string() }), created).id,
  );
  expect(await stored()).toBe(before + 1);

  await close();
  const expectRefused = async (submission: string) => {
    const refused = await send(submission);
    if (!(refused instanceof HttpStatusResponse)) {
      panic("A request without its sources must be refused");
    }
    expect(refused.code).toBe(refusal.code);
    expect(refused.response).toMatchObject({ message: refusal.message });
    expect(refused.response).not.toHaveProperty("id");
  };
  await expectRefused(key);
  await expectRefused(Bun.randomUUIDv7());
  const pending = await testDb
    .update(requestIdempotencyReceipts)
    .set({
      state: "pending",
      responseCode: null,
      responseBody: null,
      completedAt: null,
    })
    .where(eq(requestIdempotencyReceipts.idempotencyKey, key))
    .returning({ id: requestIdempotencyReceipts.id });
  expect(pending).toHaveLength(1);
  await expectRefused(key);
  expect(await stored()).toBe(before + 1);
};

// timeout: the first suite initializes the shared PGlite schema
beforeAll(async () => {
  fixture = await getRlsFixture();
}, 120_000);
afterAll(releaseRlsFixture);

test("a saved search repeats its answer while its matters are open to the person", async () => {
  const { access, ids, leave, request, testDb } = await twoMatters();
  await expectAnswerFollowsAccess({
    subject: createSavedSearch,
    input: () =>
      request(createSavedSearch, {
        by: "lawyer",
        method: "POST",
        route: "/v1/saved-searches",
        ...access,
        body: v.parse(createSavedSearch.config.body, {
          name: "Notices",
          criteria: {
            version: 1,
            query: "termination notice",
            types: ["document"],
            kinds: [],
            mimeTypes: [],
            editedByUserIds: [],
            sort: "relevance",
            workspaceIds: [ids.wsA2],
          },
        }),
      }),
    close: async () => await leave(ids.wsA2),
    testDb,
    stored: async () =>
      await testDb.$count(
        savedSearches,
        eq(savedSearches.organizationId, ids.orgA),
      ),
    refusal: {
      code: 422,
      message: "Saved search includes an inaccessible or inactive workspace",
    },
  });
});

test("a contact with its own rate repeats its answer while the person sees billing", async () => {
  const { ids, request, testDb } = await twoMatters();
  let seesBilling = true;
  await expectAnswerFollowsAccess({
    subject: createContact,
    input: () =>
      request(createContact, {
        by: "lawyer",
        method: "POST",
        route: "/v1/contacts",
        memberRole: sessionMemberRole("member", seesBilling),
        body: v.parse(createContact.config.body, {
          type: "organization",
          displayName: "Example Bakery",
          organizationName: "Example Bakery",
          defaultHourlyRate: 12_000,
        }),
      }),
    close: async () => {
      seesBilling = false;
      await Promise.resolve();
    },
    testDb,
    stored: async () =>
      await testDb.$count(contacts, eq(contacts.organizationId, ids.orgA)),
    refusal: { code: 403, message: "Forbidden" },
  });
});

test("a clause repeats its answer after its category is deleted", async () => {
  const { ids, request, testDb } = await twoMatters();
  const categoryId = createSafeId<"clauseCategory">();
  await testDb
    .insert(clauseCategories)
    .values({ id: categoryId, organizationId: ids.orgA, name: "Leases" });
  const key = Bun.randomUUIDv7();
  const send = async (submission: string) => {
    const sent = request(createClause, {
      by: "lawyer",
      method: "POST",
      route: "/v1/clauses",
      body: v.parse(createClause.config.body, {
        title: "Notice period",
        categoryId,
        body: [{ text: "Three months." }],
      }),
    });
    sent.request.headers.set("Idempotency-Key", submission);
    return await createClause.handler(sent);
  };
  const stored = async () =>
    await testDb.$count(clauses, eq(clauses.organizationId, ids.orgA));
  const before = await stored();
  const { id } = v.parse(v.object({ id: v.string() }), await send(key));

  await testDb
    .delete(clauseCategories)
    .where(eq(clauseCategories.id, categoryId));

  const repeated = await send(key);
  if (!(repeated instanceof Response)) {
    panic("The repeated request must answer from its receipt");
  }
  expect(await repeated.json()).toHaveProperty("id", id);
  const refused = await send(Bun.randomUUIDv7());
  if (!(refused instanceof HttpStatusResponse)) {
    panic("A new clause needs an existing category");
  }
  expect(refused.code).toBe(404);
  expect(await stored()).toBe(before + 1);
});

test("internal time recorded outside the policy repeats its answer while the person approves time", async () => {
  const { ids, request, testDb } = await billingActors(fixture);
  let role: "admin" | "member" = "admin";
  await expectAnswerFollowsAccess({
    subject: createInternalTime,
    input: () =>
      request(createInternalTime, {
        by: "lawyer",
        method: "POST",
        route: "/v1/time-entries/internal",
        memberRole: sessionMemberRole(role),
        body: v.parse(createInternalTime.config.body, {
          dateWorked: "2020-01-02",
          timezoneId: "UTC",
          durationMinutes: 30,
          narrative: "Archive review",
        }),
      }),
    close: async () => {
      role = "member";
      await Promise.resolve();
    },
    testDb,
    stored: async () =>
      await testDb.$count(
        timeEntries,
        eq(timeEntries.organizationId, ids.orgA),
      ),
    refusal: {
      code: 400,
      message: `Date worked is outside the ${DEFAULT_TIME_EDIT_WINDOW_DAYS}-day edit window`,
    },
  });
});

test("a new playbook repeats its answer while its source documents are open to the author", async () => {
  const { access, ids, leave, request, testDb } = await twoMatters();
  const position = {
    mode: "extract",
    sourceId: Bun.randomUUIDv7(),
    issue: "Governing law",
    ask: { question: "", content: { version: 1, type: "text" } },
    sources: [{ workspaceId: ids.wsA2, entityId: ids.entityA2 }],
    enabled: true,
  };
  await expectAnswerFollowsAccess({
    subject: createPlaybook,
    input: () =>
      request(createPlaybook, {
        by: "lawyer",
        method: "POST",
        route: "/v1/playbooks",
        ...access,
        getOrgAISettings: createTestOrgAISettingsGetter(),
        body: v.parse(createPlaybook.config.body, {
          name: "Leases",
          positions: { version: 3, items: [position] },
        }),
      }),
    close: async () => await leave(ids.wsA2),
    testDb,
    stored: async () =>
      await testDb.$count(
        playbookDefinitions,
        eq(playbookDefinitions.organizationId, ids.orgA),
      ),
    refusal: {
      code: 403,
      message: "A position cites a source document you cannot read.",
    },
  });
});

describe("a playbook from a review", () => {
  type Matters = Awaited<ReturnType<typeof twoMatters>>;

  const seedPassage = async ({ ids, testDb }: Matters) => {
    const passage = {
      id: createSafeId<"documentReviewReferencePassage">(),
      workspaceId: ids.wsA2,
      entityId: ids.entityA2,
      fileFieldId: createSafeId<"field">(),
      entityVersionId: ids.entityVersionA2,
      blockId: "para-9",
    };
    await testDb.insert(documentReviewReferencePassages).values({
      ...passage,
      organizationId: ids.orgA,
      text: "Claims must be notified within six months.",
    });
    return passage;
  };

  const seedRun = async (
    { ids, testDb }: Matters,
    positions: PlaybookPositions["items"],
  ) => {
    const runId = createSafeId<"documentReviewRun">();
    await testDb.insert(documentReviewRuns).values({
      id: runId,
      organizationId: ids.orgA,
      workspaceId: ids.wsA1,
      entityId: ids.entityA1,
      fileFieldId: createSafeId<"field">(),
      entityVersionId: ids.entityVersionA1,
      contentSha256: "d".repeat(64),
      status: "completed",
      startedAt: new Date("2026-04-30T09:00:00.000Z"),
      finishedAt: new Date("2026-04-30T09:10:00.000Z"),
      basis: {
        perspective: { type: "neutral" },
        references: [],
        playbook: {
          definitionId: null,
          versionId: null,
          provenance: "ephemeral",
          definitionSnapshot: {
            name: "Review positions",
            scope: null,
            positions: { version: 3, items: positions },
          },
        },
      },
    });
    return runId;
  };

  const citing = (
    sources: PositionSource[] | undefined,
  ): PlaybookPositions["items"] => [
    {
      mode: "extract",
      sourceId: Bun.randomUUIDv7(),
      issue: "Governing law",
      ask: { question: "", content: { version: 1, type: "text" } },
      ...(sources === undefined ? {} : { sources }),
      enabled: true,
    },
  ];

  const expectRunFollowsAccess = async (
    { access, ids, request, testDb }: Matters,
    {
      runId,
      ...rest
    }: {
      runId: SafeId<"documentReviewRun">;
      close: () => Promise<void>;
      refusal: { code: number; message: string };
    },
  ) => {
    await expectAnswerFollowsAccess({
      ...rest,
      subject: createPlaybookFromRun,
      input: () =>
        request(createPlaybookFromRun, {
          by: "lawyer",
          method: "POST",
          route: "/v1/playbooks/from-run",
          ...access,
          getOrgAISettings: createTestOrgAISettingsGetter(),
          body: { workspaceId: ids.wsA1, runId },
        }),
      testDb,
      stored: async () =>
        await testDb.$count(
          playbookDefinitions,
          eq(playbookDefinitions.organizationId, ids.orgA),
        ),
    });
  };

  test.each(["leave", "archive"] as const)(
    "repeats its answer until its matter is closed to the person: %s",
    async (end) => {
      const matters = await twoMatters();
      await expectRunFollowsAccess(matters, {
        runId: await seedRun(matters, citing(undefined)),
        close: async () => await matters[end](matters.ids.wsA1),
        refusal: { code: 404, message: "Review run not found" },
      });
    },
  );

  test("repeats its answer while the review's references are open to the person", async () => {
    const matters = await twoMatters();
    const passage = await seedPassage(matters);
    await expectRunFollowsAccess(matters, {
      runId: await seedRun(matters, [
        {
          mode: "graded",
          sourceId: Bun.randomUUIDv7(),
          issue: "Claims period",
          severity: "high",
          standard: {
            source: "reference",
            termKind: "parameter",
            passages: [passage],
          },
          ask: { mode: "auto" },
          enabled: true,
        },
      ]),
      close: async () => await matters.leave(matters.ids.wsA2),
      refusal: {
        code: 403,
        message:
          "Saving this review as a playbook needs access to every reference document it used.",
      },
    });
  });

  test("repeats its answer while its positions' source documents are open to the person", async () => {
    const matters = await twoMatters();
    const { ids, leave } = matters;
    await expectRunFollowsAccess(matters, {
      runId: await seedRun(
        matters,
        citing([{ workspaceId: ids.wsA2, entityId: ids.entityA2 }]),
      ),
      close: async () => await leave(ids.wsA2),
      refusal: {
        code: 403,
        message: "A position cites a source document you cannot read.",
      },
    });
  });
});

describe("a new skill", () => {
  const skillsOf = async ({
    ids,
    testDb,
  }: Awaited<ReturnType<typeof twoMatters>>) =>
    await testDb.$count(agentSkills, eq(agentSkills.organizationId, ids.orgA));

  /** The author with a role that can change on the way. */
  const asManager = async ({
    ids,
    testDb,
  }: Awaited<ReturnType<typeof twoMatters>>) => {
    let role: "admin" | "member" = "admin";
    const become = async (next: typeof role) => {
      role = next;
      await testDb
        .update(member)
        .set({ role })
        .where(
          and(
            eq(member.organizationId, ids.orgA),
            eq(member.userId, ids.userAdmin),
          ),
        );
    };
    await become("admin");
    return { become, role: () => role };
  };

  test("repeats its answer while its matter is open to the author", async () => {
    const matters = await twoMatters();
    const { ids, leave, request, testDb } = matters;
    await expectAnswerFollowsAccess({
      subject: createSkill,
      input: () =>
        request(createSkill, {
          by: "lawyer",
          method: "POST",
          route: "/v1/skills",
          body: {
            scope: "team",
            name: "Notice review",
            description: "Check a notice before it is served.",
            body: "Check the delivery address.",
            boundWorkspaceId: ids.wsA2,
          },
        }),
      close: async () => await leave(ids.wsA2),
      testDb,
      stored: async () => await skillsOf(matters),
      refusal: { code: 404, message: "Matter not found" },
    });
  });

  test("from a blueprint repeats its answer while its matter is open to the author", async () => {
    const matters = await twoMatters();
    const { ids, leave, request, testDb } = matters;
    await expectAnswerFollowsAccess({
      subject: createFromBlueprint,
      input: () =>
        request(createFromBlueprint, {
          by: "lawyer",
          method: "POST",
          route: "/v1/skills/from-blueprint",
          body: {
            scope: "team",
            blueprintId: BLUEPRINTS[0].id,
            boundWorkspaceId: ids.wsA2,
          },
        }),
      close: async () => await leave(ids.wsA2),
      testDb,
      stored: async () => await skillsOf(matters),
      refusal: { code: 404, message: "Matter not found" },
    });
  });

  test("for the team repeats its answer while the author manages team skills", async () => {
    const matters = await twoMatters();
    const { request, testDb } = matters;
    const { become, role } = await asManager(matters);
    await expectAnswerFollowsAccess({
      subject: uploadSkill,
      input: () =>
        request(uploadSkill, {
          by: "lawyer",
          method: "POST",
          route: "/v1/skills/upload",
          memberRole: sessionMemberRole(role()),
          body: {
            scope: "team",
            file: new File(
              [
                "---\nname: filing-review\ndescription: Review a filing.\n---\n\nCheck the deadline.\n",
              ],
              "SKILL.md",
              { type: "text/markdown" },
            ),
          },
        }),
      close: async () => await become("member"),
      testDb,
      stored: async () => await skillsOf(matters),
      refusal: {
        code: 403,
        message: "Only admins and owners can install team skills",
      },
    });
  });

  test("from the catalogue repeats its answer while the author manages team skills", async () => {
    const slug = "catalogue-review";
    const fetched = spyOn(
      catalogueSource,
      "resolveCatalogueSkillPackage",
    ).mockImplementation(
      async () =>
        await Promise.resolve(
          catalogueSource
            .parseInTreeCatalogueSkill({
              body: `---\nname: ${slug}\ndescription: Review a filing.\n---\n\nCheck the deadline.\n`,
              resourceFiles: [],
              slug,
            })
            .map((parsed) => ({ installSlug: slug, package: parsed })),
        ),
    );
    try {
      const matters = await twoMatters();
      const { request, testDb } = matters;
      const { become, role } = await asManager(matters);
      await expectAnswerFollowsAccess({
        subject: installCatalogueSkill,
        input: () =>
          request(installCatalogueSkill, {
            by: "lawyer",
            method: "POST",
            route: "/v1/catalogue/install-skill",
            memberRole: sessionMemberRole(role()),
            body: { slug },
          }),
        close: async () => await become("member"),
        testDb,
        stored: async () => await skillsOf(matters),
        refusal: {
          code: 403,
          message: "Only admins and owners can install team skills",
        },
      });
    } finally {
      fetched.mockRestore();
    }
  });

  test("for a client repeats its answer while the author may bind skills to clients", async () => {
    const matters = await twoMatters();
    const { ids, request, testDb } = matters;
    const { become, role } = await asManager(matters);
    await expectAnswerFollowsAccess({
      subject: createSkill,
      input: () =>
        request(createSkill, {
          by: "lawyer",
          method: "POST",
          route: "/v1/skills",
          memberRole: sessionMemberRole(role()),
          body: {
            scope: "team",
            name: "Client notices",
            description: "Check a notice of this client.",
            body: "Check the delivery address.",
            boundClientId: ids.contactA2,
          },
        }),
      close: async () => await become("member"),
      testDb,
      stored: async () => await skillsOf(matters),
      refusal: {
        code: 403,
        message: "Only admins and owners can bind a skill to a client",
      },
    });
  });

  const markdown =
    "---\nname: filing-review\ndescription: Review a filing.\n---\n\nCheck the deadline.\n";
  type Actors = Awaited<ReturnType<typeof twoMatters>>;
  type Send = (matters: Actors, key: string) => Promise<unknown>;
  const keyed = <Sent extends { request: Request }>(
    sent: Sent,
    key: string,
  ): Sent => {
    sent.request.headers.set("Idempotency-Key", key);
    return sent;
  };
  const creates: { create: string; send: Send }[] = [
    {
      create: "written",
      send: async ({ request }, key) =>
        await createSkill.handler(
          keyed(
            request(createSkill, {
              by: "lawyer",
              method: "POST",
              route: "/v1/skills",
              body: {
                scope: "private",
                name: "Notice review",
                description: "Check a notice before it is served.",
                body: "Check the delivery address.",
              },
            }),
            key,
          ),
        ),
    },
    {
      create: "made from a blueprint",
      send: async ({ request }, key) =>
        await createFromBlueprint.handler(
          keyed(
            request(createFromBlueprint, {
              by: "lawyer",
              method: "POST",
              route: "/v1/skills/from-blueprint",
              body: { scope: "private", blueprintId: BLUEPRINTS[0].id },
            }),
            key,
          ),
        ),
    },
    {
      create: "uploaded",
      send: async ({ request }, key) =>
        await uploadSkill.handler(
          keyed(
            request(uploadSkill, {
              by: "lawyer",
              method: "POST",
              route: "/v1/skills/upload",
              body: {
                scope: "private",
                file: new File([markdown], "SKILL.md", {
                  type: "text/markdown",
                }),
              },
            }),
            key,
          ),
        ),
    },
    {
      create: "saved from a chat draft",
      send: async ({ request }, key) =>
        await saveSkillDraft.handler(
          keyed(
            request(saveSkillDraft, {
              by: "lawyer",
              method: "POST",
              route: "/v1/skills/drafts/save",
              body: { markdown, resources: [], approvedNames: [] },
            }),
            key,
          ),
        ),
    },
  ];

  test.each(creates)(
    "$create repeats its answer only while the skill exists",
    async ({ send }) => {
      const matters = await twoMatters();
      const { ids, testDb } = matters;
      const existing = await testDb
        .select({ id: agentSkills.id })
        .from(agentSkills)
        .where(eq(agentSkills.organizationId, ids.orgA));
      const known = new Set(existing.map(({ id }) => id));
      const key = Bun.randomUUIDv7();
      await send(matters, key);
      const rows = await testDb
        .select({ id: agentSkills.id })
        .from(agentSkills)
        .where(eq(agentSkills.organizationId, ids.orgA));
      const made = rows.filter(({ id }) => !known.has(id));
      expect(made).toHaveLength(1);
      const [skill] = made;
      if (skill === undefined) {
        return expect.unreachable("The create stored no skill");
      }
      const repeated = await send(matters, key);
      if (!(repeated instanceof Response)) {
        return panic("The repeated request must answer from its receipt");
      }
      expect(await repeated.text()).toContain(skill.id);

      await testDb.delete(agentSkills).where(eq(agentSkills.id, skill.id));
      const refused = await send(matters, key);
      if (!(refused instanceof HttpStatusResponse)) {
        return panic("A repeat must not name a skill that is gone");
      }
      expect(refused.code).toBe(404);
      expect(refused.response).toMatchObject({ message: "Skill not found" });
      expect(JSON.stringify(refused.response)).not.toContain(skill.id);
      // The request itself is still allowed: under a new key it creates again.
      await send(matters, Bun.randomUUIDv7());
      expect(await skillsOf(matters)).toBe(existing.length + 1);
      return undefined;
    },
  );
});
