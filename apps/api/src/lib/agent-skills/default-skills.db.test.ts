import { Result } from "better-result";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  spyOn,
  test,
} from "bun:test";
import { and, eq, sql } from "drizzle-orm";
import { readFileSync } from "node:fs";
import nodePath from "node:path";

import { member } from "@/api/db/auth-schema";
import { agentSkills, auditLogs } from "@/api/db/schema";
import { hashSkillContent } from "@/api/lib/agent-skills/content-hash";
import { seedDefaultSkills } from "@/api/lib/agent-skills/default-skills";
import * as capture from "@/api/lib/analytics/capture";
import { AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { getAuth } from "@/api/lib/auth";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  brandPersistedOrganizationId,
  brandPersistedUserId,
} from "@/api/lib/safe-id-boundaries";
import * as capacity from "@/api/lib/skills/capacity";
import { insertTestSkill } from "@/api/tests/helpers/agent-skill-db";
import { signInHuman } from "@/api/tests/helpers/human-session";
import type { HumanBrowser } from "@/api/tests/helpers/human-session";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// Default skills arrive with the membership: the real organization plugin
// flows create the member, and its hooks install the defaults.

setDefaultTimeout(120_000);

const DEFAULT_COMMANDS = ["compare", "draft", "risks", "summarize"];

let testDb: TestDatabase;
const seedStatements: string[] = [];

beforeAll(async () => {
  testDb = await initAgentAuthTestDb({
    logger: {
      logQuery: (query) => {
        if (query.includes("agent_skill_capacity(")) {
          seedStatements.push("capacity");
        }
        if (/insert into "agent_skills"/iu.test(query)) {
          seedStatements.push("insert");
        }
      },
    },
  });
});

afterAll(async () => {
  await releaseAgentAuthTestDb();
});

type Membership = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
};

const memberSkills = async ({ organizationId, userId }: Membership) =>
  await testDb
    .select({
      command: agentSkills.command,
      id: agentSkills.id,
      origin: agentSkills.origin,
      scope: agentSkills.scope,
    })
    .from(agentSkills)
    .where(
      and(
        eq(agentSkills.organizationId, organizationId),
        eq(agentSkills.userId, userId),
      ),
    );

const skillCreationAudits = async ({ organizationId, userId }: Membership) =>
  await testDb
    .select({ resourceId: auditLogs.resourceId })
    .from(auditLogs)
    .where(
      and(
        eq(auditLogs.organizationId, organizationId),
        eq(auditLogs.userId, userId),
        eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.AGENT_SKILL),
      ),
    );

const createOrganization = async (owner: HumanBrowser) => {
  const organization = await getAuth().api.createOrganization({
    body: {
      name: "Default skills",
      slug: `default-skills-${Bun.randomUUIDv7()}`,
    },
    headers: owner.headers(),
  });
  return brandPersistedOrganizationId(organization.id);
};

const expectDefaults = async (membership: Membership) => {
  const skills = await memberSkills(membership);
  expect(skills).toHaveLength(DEFAULT_COMMANDS.length);
  expect(new Set(skills.map(({ command }) => command))).toEqual(
    new Set(DEFAULT_COMMANDS),
  );
  expect(new Set(skills.map(({ scope }) => scope))).toEqual(
    new Set(["private"]),
  );
  expect(new Set(skills.map(({ origin }) => origin))).toEqual(
    new Set(["default"]),
  );
  const audits = await skillCreationAudits(membership);
  expect(audits.map(({ resourceId }) => resourceId).toSorted()).toEqual(
    skills.map(({ id }) => id).toSorted(),
  );
};

describe("default skills for a new membership", () => {
  test("creating an organization installs the creator's defaults", async () => {
    const owner = await signInHuman(
      `default-skills-owner-${Bun.randomUUIDv7()}@stella.dev`,
    );

    seedStatements.length = 0;
    const organizationId = await createOrganization(owner);
    expect(seedStatements).toEqual(["capacity", "insert"]);

    await expectDefaults({
      organizationId,
      userId: brandPersistedUserId(owner.userId),
    });
  });

  const inviteMember = async () => {
    const auth = getAuth();
    const owner = await signInHuman(
      `default-skills-inviter-${Bun.randomUUIDv7()}@stella.dev`,
    );
    const organizationId = await createOrganization(owner);
    const invitee = await signInHuman(
      `default-skills-invitee-${Bun.randomUUIDv7()}@stella.dev`,
    );
    const invitation = await auth.api.createInvitation({
      body: { email: invitee.email, role: "member", organizationId },
      headers: owner.headers(),
    });

    return {
      membership: {
        organizationId,
        userId: brandPersistedUserId(invitee.userId),
      },
      accept: async () =>
        await auth.api.acceptInvitation({
          body: { invitationId: invitation.id },
          headers: invitee.headers(),
        }),
    };
  };

  test("accepting an invitation installs the new member's defaults", async () => {
    const { accept, membership } = await inviteMember();
    await accept();
    await expectDefaults(membership);
  });

  test("invitation acceptance commits membership when both starter seeding and reporting fail", async () => {
    const { accept, membership } = await inviteMember();
    const { organizationId, userId } = membership;
    const read = spyOn(
      capacity,
      "availablePrivateSkills",
    ).mockRejectedValueOnce(new TypeError("Capacity unavailable"));
    const report = spyOn(capture, "captureError").mockImplementation(() => {
      throw new TypeError("Capture unavailable");
    });
    try {
      // Read back the membership even if the request rejected.
      const accepted = await Result.tryPromise(accept);
      expect(
        await testDb
          .select({ id: member.userId })
          .from(member)
          .where(
            and(
              eq(member.organizationId, organizationId),
              eq(member.userId, userId),
            ),
          ),
      ).toEqual([{ id: userId }]);
      expect(accepted.isOk()).toBe(true);
      expect(report).toHaveBeenCalledTimes(1);
      expect(await memberSkills(membership)).toEqual([]);
      expect(await skillCreationAudits(membership)).toEqual([]);
    } finally {
      report.mockRestore();
      read.mockRestore();
    }
  });

  test("seeding the same membership again writes nothing", async () => {
    const owner = await signInHuman(
      `default-skills-repeat-${Bun.randomUUIDv7()}@stella.dev`,
    );
    const membership = {
      organizationId: await createOrganization(owner),
      userId: brandPersistedUserId(owner.userId),
    };

    await testDb.transaction(async (tx) => {
      await seedDefaultSkills({
        ...membership,
        tx: testTransaction(tx),
      });
    });

    await expectDefaults(membership);
  });
});

const BACKFILL_MIGRATION = "20260925230400_agent_skill_default_backfill";
const DEFAULT_ORIGIN_MIGRATION = "20261003123500_agent_skill_default_origin";

// The statements run one by one on the test connection, so the migrator's
// COMMIT/BEGIN split is flattened and the session timeouts it sets are reset.
const applyMigration = async (name: string) => {
  const migrationPath = nodePath.resolve(
    import.meta.dir,
    `../../../drizzle/${name}/migration.sql`,
  );
  const statements = readFileSync(migrationPath, "utf-8")
    .replace(/^COMMIT;$/gmu, "")
    .replace(/^BEGIN;$/gmu, "")
    .split("--> statement-breakpoint")
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
  for (const statement of statements) {
    await testDb.execute(sql.raw(statement));
  }
  await testDb.execute(sql`RESET lock_timeout`);
  await testDb.execute(sql`RESET statement_timeout`);
};

// Defaults seeded before the `default` origin existed carry `authored`.
const markDefaultsAuthored = async ({ organizationId, userId }: Membership) => {
  await testDb
    .update(agentSkills)
    .set({ origin: "authored" })
    .where(
      and(
        eq(agentSkills.organizationId, organizationId),
        eq(agentSkills.userId, userId),
      ),
    );
};

const ownerMembership = async (label: string): Promise<Membership> => {
  const owner = await signInHuman(
    `default-skills-${label}-${Bun.randomUUIDv7()}@stella.dev`,
  );
  return {
    organizationId: await createOrganization(owner),
    userId: brandPersistedUserId(owner.userId),
  };
};

const deleteMemberSkills = async (
  { organizationId, userId }: Membership,
  commands: readonly string[],
) => {
  for (const command of commands) {
    await testDb
      .delete(agentSkills)
      .where(
        and(
          eq(agentSkills.organizationId, organizationId),
          eq(agentSkills.userId, userId),
          eq(agentSkills.command, command),
        ),
      );
  }
};

describe("default skills for memberships that predate seeding at creation", () => {
  test("the backfill installs defaults only where the retired seed gate would", async () => {
    const unseeded = await ownerMembership("backfill-unseeded");
    await deleteMemberSkills(unseeded, DEFAULT_COMMANDS);
    const seeded = await ownerMembership("backfill-seeded");
    await deleteMemberSkills(seeded, ["summarize"]);
    // The backfill gate reads `authored`, the origin defaults had when it ran.
    await markDefaultsAuthored(seeded);

    await applyMigration(BACKFILL_MIGRATION);
    await applyMigration(DEFAULT_ORIGIN_MIGRATION);

    const backfilled = await testDb
      .select({
        body: agentSkills.body,
        command: agentSkills.command,
        contentHash: agentSkills.contentHash,
        description: agentSkills.description,
        name: agentSkills.name,
        origin: agentSkills.origin,
        scope: agentSkills.scope,
      })
      .from(agentSkills)
      .where(
        and(
          eq(agentSkills.organizationId, unseeded.organizationId),
          eq(agentSkills.userId, unseeded.userId),
        ),
      );
    expect(backfilled).toHaveLength(DEFAULT_COMMANDS.length);
    expect(new Set(backfilled.map(({ command }) => command))).toEqual(
      new Set(DEFAULT_COMMANDS),
    );
    for (const {
      body,
      contentHash,
      description,
      name,
      origin,
      scope,
    } of backfilled) {
      expect({ origin, scope }).toEqual({
        origin: "default",
        scope: "private",
      });
      expect(contentHash).toBe(
        hashSkillContent({
          body,
          compatibility: null,
          description,
          license: null,
          metadata: {},
          name,
          resources: [],
          version: null,
        }),
      );
    }

    const kept = await memberSkills(seeded);
    expect(kept).toHaveLength(DEFAULT_COMMANDS.length - 1);
    expect(new Set(kept.map(({ command }) => command))).toEqual(
      new Set(DEFAULT_COMMANDS.filter((command) => command !== "summarize")),
    );
    expect(new Set(kept.map(({ origin }) => origin))).toEqual(
      new Set(["default"]),
    );
  });

  test("the origin backfill leaves a member's own skills authored", async () => {
    const membership = await ownerMembership("origin-backfill-own");
    await markDefaultsAuthored(membership);
    const ownSkillId = await insertTestSkill(testDb, {
      ...membership,
      slug: "summarize-mine",
      command: "mine",
    });
    const teamSkillId = await insertTestSkill(testDb, {
      ...membership,
      scope: "team",
      slug: "summarize-default",
    });

    await applyMigration(DEFAULT_ORIGIN_MIGRATION);

    const rows = await testDb
      .select({ id: agentSkills.id, origin: agentSkills.origin })
      .from(agentSkills)
      .where(
        and(
          eq(agentSkills.organizationId, membership.organizationId),
          eq(agentSkills.userId, membership.userId),
        ),
      );
    const originOf = new Map(rows.map(({ id, origin }) => [id, origin]));
    expect(originOf.get(ownSkillId)).toBe("authored");
    expect(originOf.get(teamSkillId)).toBe("authored");
    expect(rows.filter(({ origin }) => origin === "default")).toHaveLength(
      DEFAULT_COMMANDS.length,
    );
  });

  test("the origin backfill leaves a member's own skill under a starter slug authored", async () => {
    const membership = await ownerMembership("origin-backfill-collision");
    await deleteMemberSkills(membership, ["summarize"]);
    await markDefaultsAuthored(membership);
    // The member recreates the deleted starter word for word; only who wrote
    // its first revision tells it apart.
    const name = "Summarise a document";
    const description = "Get a structured summary of the key terms";
    const body =
      "Summarise this document. Cover parties, key obligations, dates, financial terms, and any termination or liability provisions.";
    const ownSkillId = createSafeId<"agentSkill">();
    await testDb.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT set_config('app.user_id', ${membership.userId}, true)`,
      );
      await tx.insert(agentSkills).values({
        id: ownSkillId,
        organizationId: membership.organizationId,
        userId: membership.userId,
        scope: "private",
        origin: "authored",
        slug: "summarize-default",
        name,
        description,
        metadata: {},
        contentHash: hashSkillContent({
          body,
          compatibility: null,
          description,
          license: null,
          metadata: {},
          name,
          resources: [],
          version: null,
        }),
        body,
        enabled: true,
        command: "summarize",
      });
    });

    await applyMigration(DEFAULT_ORIGIN_MIGRATION);

    const rows = await memberSkills(membership);
    const originOf = new Map(rows.map(({ id, origin }) => [id, origin]));
    expect(originOf.get(ownSkillId)).toBe("authored");
    expect(rows.filter(({ origin }) => origin === "default")).toHaveLength(
      DEFAULT_COMMANDS.length - 1,
    );
  });
});
