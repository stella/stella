import { Result } from "better-result";
import { afterAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import path from "node:path";

import { SKILL_NOT_PUBLISHED_CODE } from "@stll/api-contract";
import { createTestState } from "@stll/test-state";

import type { SafeDb, ScopedDb } from "@/api/db/safe-db";
import {
  agentSkillResources,
  agentSkills,
  billingGuidelineFiles,
} from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import { appendCustomSkillEntries } from "@/api/handlers/catalogue/list";
import { resolveCatalogueSkillHandleMaps } from "@/api/handlers/catalogue/skill-handles";
import { listBillingKnowledgeFiles } from "@/api/handlers/organization-settings/billing-drafts";
import readBillingDrafts from "@/api/handlers/organization-settings/billing-drafts/get";
import updateBillingDrafts from "@/api/handlers/organization-settings/billing-drafts/update";
import listSkillCommands from "@/api/handlers/skills/commands/list";
import { createSkillExport } from "@/api/handlers/skills/export";
import getSkill from "@/api/handlers/skills/get";
import listSkills from "@/api/handlers/skills/list";
import { createResourceArchive } from "@/api/handlers/skills/resources/archive";
import { createResourceDownload } from "@/api/handlers/skills/resources/download";
import { NO_SKILL_BINDING_SCOPE } from "@/api/lib/agent-skills/binding";
import { readSkillSnapshot } from "@/api/lib/agent-skills/skill-snapshot";
import {
  listAvailableChatSkillMetadata,
  loadAvailableChatSkills,
  readAvailableChatSkillResource,
  resolveActiveSkillContext,
} from "@/api/lib/agent-skills/skills";
import { resolveTeamSkillRefs } from "@/api/lib/agent-skills/team-skill-refs";
import {
  loadBillingGuidelines,
  loadUnpublishedGuidelineFiles,
} from "@/api/lib/billing/billing-guidelines";
import type { SafeId } from "@/api/lib/branded-types";
import { toSafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { buildFeatureAccessSnapshot } from "@/api/lib/feature-access/snapshot";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import {
  handlerFailure,
  insertTestSkill,
  skillHandlerContext,
} from "@/api/tests/helpers/agent-skill-db";
import { callerTierOf } from "@/api/tests/helpers/caller-skill-tier";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const SRC_ROOT = path.join(import.meta.dir, "../..");
const TEXT = "Text nobody published.";
const SLUG = "never-published";
const FILE = "references/rules.md";

const testState = createTestState({ file: import.meta.path, config: env });
let testDb: TestDatabase;
const scopedDb: ScopedDb = async (fn) => await transactionScopedDb(testDb)(fn);
let ids: TestIds;
let skillId: SafeId<"agentSkill">;
let resourceId: SafeId<"agentSkillResource">;

testState.beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
  skillId = await insertTestSkill(testDb, {
    body: TEXT,
    command: SLUG,
    organizationId: ids.orgA,
    publication: "unpublished",
    scope: "team",
    slug: SLUG,
    userId: ids.userAdmin,
  });
  resourceId = toSafeId<"agentSkillResource">(Bun.randomUUIDv7());
  await testDb.insert(agentSkillResources).values({
    content: TEXT,
    id: resourceId,
    organizationId: ids.orgA,
    path: FILE,
    sizeBytes: TEXT.length,
    skillId,
  });
  await testDb
    .insert(billingGuidelineFiles)
    .values({ clientId: null, organizationId: ids.orgA, resourceId });
});

afterAll(async () => {
  await testDb.delete(agentSkills).where(eq(agentSkills.id, skillId));
  await releaseRlsFixture();
});

const safeDb = () =>
  asTestRaw<SafeDb>(createSafeDb(testDb, [], ids.orgA, ids.userAdmin));

const context = <TContext>(
  fields: Pick<
    Parameters<typeof skillHandlerContext<TContext>>[0],
    "body" | "params" | "query"
  >,
): TContext =>
  skillHandlerContext<TContext>({
    featureAccessSnapshot: buildFeatureAccessSnapshot({
      enrolments: [
        {
          featureId: "time-billing",
          organizationId: ids.orgA,
          userId: ids.userAdmin,
        },
      ],
      identity: { email: "admin@example.test", emailVerified: true },
      organizationId: ids.orgA,
      userId: ids.userAdmin,
    }),
    organizationId: ids.orgA,
    testDb,
    userId: ids.userAdmin,
    ...fields,
  });

const caller = () => ({
  organizationId: ids.orgA,
  safeDb: safeDb(),
  userId: ids.userAdmin,
});

const chat = () => ({ ...caller(), bindingScope: NO_SKILL_BINDING_SCOPE });

const storedRow = async () =>
  (
    await testDb.select().from(agentSkills).where(eq(agentSkills.id, skillId))
  ).map((row) => ({ ...row, tier: callerTierOf("admin") }));

const active = async (request: { skillId?: SafeId<"agentSkill"> }) =>
  await resolveActiveSkillContext({
    ...caller(),
    activeSkill: { skillName: SLUG, state: "published", ...request },
    memberRole: sessionMemberRole("admin"),
  });

const published = () => ({ id: skillId, state: "published" as const });

const errorCodeOf = (read: Result<unknown, unknown>) =>
  Result.isError(read) && HandlerError.is(read.error)
    ? read.error.code
    : undefined;
const refusalOf = (answer: unknown) => handlerFailure(answer)?.refusal;

/** The refusal each read of the published state answers with. */
const PUBLISHED_READS = {
  "skills.get": async () =>
    refusalOf(
      await getSkill.handler(
        context({ params: { skillId }, query: { state: "published" } }),
      ),
    ),
  "skills.export": async () =>
    refusalOf(
      await createSkillExport().handler(
        context({
          params: { skillId },
          query: { format: "zip", state: "published" },
        }),
      ),
    ),
  "skills.resources.archive": async () =>
    refusalOf(
      await createResourceArchive().handler(
        context({
          body: { resourceIds: [resourceId] },
          params: { skillId },
          query: { state: "published" },
        }),
      ),
    ),
  "skills.resources.download": async () =>
    refusalOf(
      await createResourceDownload().handler(
        context({
          params: { skillId },
          query: { resourceId, state: "published" },
        }),
      ),
    ),
  "skill rewrite": async () =>
    errorCodeOf(
      await readSkillSnapshot(safeDb(), {
        organizationId: ids.orgA,
        skillId,
        userId: ids.userAdmin,
      }),
    ),
  "chat opened from the skill": async () =>
    errorCodeOf(await active({ skillId })),
} satisfies Record<string, () => Promise<string | undefined>>;

/** What everything that runs skills, or offers them to run, gets of it. */
const USES = {
  "slash commands": async () => await listSkillCommands.handler(context({})),
  "command texts of the list": async () => {
    const list = asTestRaw<{ installed: { body: string | null }[] }>(
      await listSkills.handler(context({ query: { limit: 100 } })),
    );
    return list.installed.map(({ body }) => body);
  },
  "chat catalog": async () =>
    (await listAvailableChatSkillMetadata(chat())).unwrap(),
  "chat load": async () => [
    ...(
      await loadAvailableChatSkills({ ...chat(), skillNames: [SLUG] })
    ).unwrap(),
    ...(
      await loadAvailableChatSkills({
        ...chat(),
        activeSkill: published(),
        skillNames: [SLUG],
      })
    ).unwrap(),
  ],
  "chat resource": async () =>
    (
      await readAvailableChatSkillResource({
        ...chat(),
        activeSkill: published(),
        path: FILE,
        skillName: SLUG,
      })
    ).unwrap(),
  "chat by name": async () => (await active({})).unwrapOr(null),
  "linked skills of an extraction": async () =>
    (
      await resolveTeamSkillRefs(scopedDb, {
        organizationId: ids.orgA,
        prompts: [`[Rules](#stella-skill-ref=${SLUG})`],
      })
    ).loaded,
  "catalogue handles": async () => [
    ...resolveCatalogueSkillHandleMaps({
      memberRole: sessionMemberRole("admin"),
      rows: await storedRow(),
      userId: ids.userAdmin,
    }).chatSkillIdBySlug,
  ],
  "catalogue entries": async () => {
    const response: Parameters<typeof appendCustomSkillEntries>[0]["response"] =
      [];
    appendCustomSkillEntries({
      curatedSlugs: new Set(),
      memberRole: sessionMemberRole("admin"),
      organizationId: ids.orgA,
      response,
      skills: await storedRow(),
      userId: ids.userAdmin,
    });
    return response.map(({ chatSkillId }) => chatSkillId);
  },
  "billing drafts": async () =>
    (
      await loadBillingGuidelines({
        clientIds: [],
        organizationId: ids.orgA,
        safeDb: safeDb(),
      })
    ).unwrap(),
  "billing guideline picker": async () =>
    asTestRaw<{ items: unknown[] }>(
      await listBillingKnowledgeFiles.handler(
        context({ query: { query: "rules" } }),
      ),
    ).items,
} satisfies Record<string, () => Promise<unknown>>;

test("a skill nobody published never passes for a published one", async () => {
  testState.setConfig("FEATURE_TIME_BILLING", true);
  for (const [reader, read] of Object.entries(PUBLISHED_READS)) {
    expect({ reader, refusal: await read() }).toEqual({
      reader,
      refusal: SKILL_NOT_PUBLISHED_CODE,
    });
  }
  for (const [reader, read] of Object.entries(USES)) {
    const given = JSON.stringify(await read());
    const served = [TEXT, SLUG, skillId, resourceId].filter((part) =>
      given.includes(part),
    );
    expect({ reader, served }).toEqual({ reader, served: [] });
  }
});

test("a guideline chosen before is kept and named, but not chosen anew", async () => {
  testState.setConfig("FEATURE_TIME_BILLING", true);
  const save = async (resourceIds: SafeId<"agentSkillResource">[]) => {
    const settings = asTestRaw<{ updatedAt: string }>(
      await readBillingDrafts.handler(context({ query: {} })),
    );
    return handlerFailure(
      await updateBillingDrafts.handler(
        context({
          body: { expectedUpdatedAt: settings.updatedAt, resourceIds },
        }),
      ),
    );
  };
  const waiting = async () =>
    (
      await loadUnpublishedGuidelineFiles({
        clientIds: [],
        organizationId: ids.orgA,
        safeDb: safeDb(),
      })
    ).unwrap();
  expect(await waiting()).toMatchObject([{ fileId: resourceId, skillId }]);
  expect(await save([resourceId])).toBeNull();
  expect(await waiting()).toHaveLength(1);
  expect(await save([])).toBeNull();
  expect(await save([resourceId])).toMatchObject({ code: 400 });
});

/** Every module that queries skills, and why an unpublished one is safe there. */
const READERS: Readonly<Record<string, string>> = {
  "handlers/catalogue/list.ts": "Lists it switched off, without a chat.",
  "handlers/chat/skill-availability/list.ts": "Reads tools, not the text.",
  "handlers/chat/skill-law-notices.ts": "Names it beside its open reviews.",
  "handlers/organization-settings/billing-drafts.ts":
    "Offers files of published skills.",
  "handlers/organization-settings/billing-drafts/update.ts":
    "Accepts files of published skills and those already chosen.",
  "handlers/skill-builds/citation-check.ts":
    "Says how far its citations were checked.",
  "handlers/skills/commands/list.ts": "Serves switched-on skills.",
  "handlers/skills/get.ts": "Names who last edited it.",
  "handlers/skills/list.ts": "Says whether it is published.",
  "handlers/skills/managed-skill.ts": "Checks who may edit it.",
  "handlers/skills/proposals/list.ts":
    "Reads the caller's tier and latest revision ID to select proposal summaries.",
  "lib/account-export/pages.ts": "A member's own data.",
  "lib/agent-skills/access.ts": "Checks who may read or edit it.",
  "lib/agent-skills/citation-backfill.ts": "Indexes the law it cites.",
  "lib/agent-skills/content-hash.ts": "Hashes the stored text.",
  "lib/agent-skills/edit-skill.ts": "Edits it.",
  "lib/agent-skills/grant-store.ts": "Reads who has access, not the text.",
  "lib/agent-skills/law-proposals.ts": "Proposes an edit of it.",
  "lib/agent-skills/member-edit-access.ts": "Checks who may edit it.",
  "lib/agent-skills/skill-folder-write.ts":
    "Locks the skill to retain build checks. Draft checks wait for publication.",
  "lib/agent-skills/skill-folder.ts": "Refuses its published state.",
  "lib/agent-skills/skill-package-store.ts": "Edits it.",
  "lib/agent-skills/skills.ts": "Serves switched-on skills and drafts.",
  "lib/agent-skills/team-skill-refs.ts": "Serves switched-on skills.",
  "lib/billing/billing-guidelines.ts": "Drafts from published skills.",
  "lib/db/aggregate-lock.ts": "Locks it.",
  "lib/signals/read.ts": "Checks who may see a signal about it.",
  "lib/skill-builds/own-file-names.ts":
    "Scans what its author has just saved for names.",
  "lib/skills/install.ts": "Finds a free name.",
};
const SKILL_READ =
  /(?:from|Join)\(\s*(?:agentSkills|skills)\s*[,)]|query\.agentSkills\b|(?:FROM|JOIN) (?:\$\{agentSkills\}|(?:public\.)?agent_skills\b)/u;

test("a new reader of skills says what it does with an unpublished one", async () => {
  const readers: string[] = [];
  for await (const file of new Bun.Glob("{handlers,lib}/**/*.ts").scan(
    SRC_ROOT,
  )) {
    if (
      !file.endsWith(".test.ts") &&
      SKILL_READ.test(await Bun.file(path.join(SRC_ROOT, file)).text())
    ) {
      readers.push(file);
    }
  }
  expect(readers.toSorted()).toEqual(Object.keys(READERS).toSorted());
});
