import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { and, eq, inArray } from "drizzle-orm";

import {
  listSkillMetadata,
  loadSkill,
  SKILL_REQUIRED_TOOLS_METADATA_KEY,
} from "@stll/skills";

import type { ScopedDb } from "@/api/db/safe-db";
import { agentSkills } from "@/api/db/schema";
import { readSkillBindingScope, UNBOUND } from "@/api/lib/agent-skills/binding";
import { promptSkillCatalog } from "@/api/lib/agent-skills/prompt-skill-catalog";
import { ACTIVE_SKILL_BODY_PROMPT_MAX_CHARS } from "@/api/lib/agent-skills/skills";
import type { SafeId } from "@/api/lib/branded-types";
import { insertTestSkill } from "@/api/tests/helpers/agent-skill-db";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import { resolveTeamSkillRefs, teamSkillRefsMessage } from "./team-skill-refs";

let testDb: TestDatabase;
let ids: TestIds;
const sharedSkillIds: SafeId<"agentSkill">[] = [];
const caseSkillIds: SafeId<"agentSkill">[] = [];
const suffix = Bun.randomUUIDv7().slice(-8);
const TEAM = `team-review-${suffix}`;
const DISABLED = `disabled-review-${suffix}`;
const PRIVATE = `private-review-${suffix}`;
const OTHER_ORG = `other-org-review-${suffix}`;
const MISSING = `missing-review-${suffix}`;

beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
  const seed = async (
    slug: string,
    scope: "private" | "team",
    organizationId = ids.orgA,
  ) => {
    const id = await insertTestSkill(testDb, {
      body: `Instructions of ${slug}.`,
      organizationId,
      scope,
      slug,
      userId: organizationId === ids.orgA ? ids.userAdmin : ids.userB1,
    });
    sharedSkillIds.push(id);
    return id;
  };
  await seed(TEAM, "team");
  const disabled = await seed(DISABLED, "team");
  await testDb
    .update(agentSkills)
    .set({ enabled: false })
    .where(eq(agentSkills.id, disabled));
  await seed(PRIVATE, "private");
  await seed(OTHER_ORG, "team", ids.orgB);
});

afterEach(async () => {
  if (caseSkillIds.length > 0) {
    await testDb
      .delete(agentSkills)
      .where(inArray(agentSkills.id, caseSkillIds));
    caseSkillIds.length = 0;
  }
});

afterAll(async () => {
  await testDb
    .delete(agentSkills)
    .where(inArray(agentSkills.id, sharedSkillIds));
  await releaseRlsFixture();
});

const scopedDb: ScopedDb = async (fn) => await transactionScopedDb(testDb)(fn);

const ref = (slug: string) => `[${slug}](#stella-skill-ref=${slug})`;

describe("skill refs in property prompts", () => {
  test("extraction reads every skill the matter's property editor offers", async () => {
    const here = `here-${suffix}`;
    const elsewhere = `elsewhere-${suffix}`;
    const client = `same-client-${suffix}`;
    const tools = `tools-${suffix}`;
    const shadowed = "playbook-builder";
    const shipped = "skill-builder";
    caseSkillIds.push(
      await insertTestSkill(testDb, {
        organizationId: ids.orgA,
        userId: ids.userAdmin,
        scope: "private",
        slug: shipped,
      }),
    );
    for (const [slug, binding] of [
      [here, { boundWorkspaceId: ids.wsA1, boundClientId: null }],
      [elsewhere, { boundWorkspaceId: ids.wsA2, boundClientId: null }],
      [client, { boundClientId: ids.contactA, boundWorkspaceId: null }],
      [shadowed, UNBOUND],
      [tools, UNBOUND],
    ] as const) {
      const id = await insertTestSkill(testDb, {
        organizationId: ids.orgA,
        userId: ids.userAdmin,
        scope: "team",
        slug,
        binding,
        body: `Instructions of ${slug}.`,
      });
      caseSkillIds.push(id);
      if (slug === tools) {
        await testDb
          .update(agentSkills)
          .set({
            metadata: { [SKILL_REQUIRED_TOOLS_METADATA_KEY]: "save_playbook" },
            updatedBy: ids.userAdmin,
          })
          .where(eq(agentSkills.id, id));
      }
    }
    const offered = await scopedDb(async (tx) =>
      promptSkillCatalog({
        catalog: "team",
        binding: await readSkillBindingScope(tx, ids.wsA1),
        installed: await tx
          .select()
          .from(agentSkills)
          .where(
            and(
              eq(agentSkills.organizationId, ids.orgA),
              inArray(agentSkills.id, [...sharedSkillIds, ...caseSkillIds]),
            ),
          ),
        // Both shipped skills currently require tools. Exercise a tool-free
        // catalog entry against the real shipped instructions.
        builtIn: listSkillMetadata()
          .filter(({ name }) => name === shipped || name === shadowed)
          .map((skill) => ({ ...skill, metadata: {} })),
      }),
    );
    const slugs = offered.map(({ slug }) => slug);
    expect(slugs.toSorted()).toEqual(
      [TEAM, here, client, shadowed, shipped].toSorted(),
    );
    for (const slug of slugs) {
      const refs = await resolveTeamSkillRefs(scopedDb, {
        organizationId: ids.orgA,
        workspaceId: ids.wsA1,
        prompts: [ref(slug)],
      });
      expect(refs.unavailable).toEqual([]);
      expect(refs.loaded.map(({ body }) => body)).toEqual([
        slug === shipped ? loadSkill(slug).body : `Instructions of ${slug}.`,
      ]);
    }
  });

  test("a linked skill applies only in its matter or client", async () => {
    const matter = `matter-${suffix}`;
    const client = `client-${suffix}`;
    for (const [slug, binding] of [
      [matter, { boundWorkspaceId: ids.wsA1, boundClientId: null }],
      [client, { boundWorkspaceId: null, boundClientId: ids.contactA }],
    ] as const) {
      caseSkillIds.push(
        await insertTestSkill(testDb, {
          organizationId: ids.orgA,
          userId: ids.userAdmin,
          scope: "team",
          slug,
          binding,
        }),
      );
    }
    const load = async (workspaceId: typeof ids.wsA1) =>
      await resolveTeamSkillRefs(scopedDb, {
        organizationId: ids.orgA,
        prompts: [ref(matter), ref(client)],
        workspaceId,
      });
    expect((await load(ids.wsA1)).loaded.map((row) => row.slug)).toEqual([
      matter,
      client,
    ]);
    expect((await load(ids.wsA2)).unavailable).toEqual([matter, client]);
  });

  test("load only the organization's enabled team skills", async () => {
    const refs = await resolveTeamSkillRefs(scopedDb, {
      organizationId: ids.orgA,
      prompts: [
        `Summarise the term using ${ref(TEAM)} and ${ref(PRIVATE)}.`,
        `Check ${ref(DISABLED)}, ${ref(OTHER_ORG)} and ${ref(MISSING)}.`,
        `Again ${ref(TEAM)}.`,
      ],
    });

    expect(refs.loaded.map(({ slug, body }) => ({ slug, body }))).toEqual([
      { slug: TEAM, body: `Instructions of ${TEAM}.` },
    ]);
    expect(refs.unavailable).toEqual([PRIVATE, DISABLED, OTHER_ORG, MISSING]);
  });

  test("tell the model which linked skills it has and which it lacks", async () => {
    const refs = await resolveTeamSkillRefs(scopedDb, {
      organizationId: ids.orgA,
      prompts: [`Use ${ref(TEAM)} and ${ref(PRIVATE)}.`],
    });

    const message = teamSkillRefsMessage(refs);

    expect(message).toContain(`Instructions of ${TEAM}.`);
    expect(message).toContain(PRIVATE);
    expect(message).not.toContain(`Instructions of ${PRIVATE}.`);
  });

  test("a linked skill body past the prompt cap is cut and says so", () => {
    const body = "x".repeat(ACTIVE_SKILL_BODY_PROMPT_MAX_CHARS + 1);

    const message = teamSkillRefsMessage({
      loaded: [{ body, name: "Long", slug: "long" }],
      notPreloaded: [],
      unavailable: [],
    });

    expect(message).toContain("the rest is cut");
    expect(message).not.toContain(body);
    expect(message).toContain(
      body.slice(0, ACTIVE_SKILL_BODY_PROMPT_MAX_CHARS),
    );
  });

  test("prompts without skill links add nothing", async () => {
    const refs = await resolveTeamSkillRefs(scopedDb, {
      organizationId: ids.orgA,
      prompts: ["Extract the effective date."],
    });

    expect(teamSkillRefsMessage(refs)).toBeNull();
  });
});
