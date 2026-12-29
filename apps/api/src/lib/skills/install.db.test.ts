import { panic, Result } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { and, eq, inArray } from "drizzle-orm";

import { sha256Hex as hashSha256Hex } from "@stll/sha256/node";

import type { SafeDb } from "@/api/db/safe-db";
import { agentSkills } from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { INSTALLED_SKILL_USE } from "@/api/lib/agent-skills/skill-publication";
import type { safeOutboundFetchBytes } from "@/api/lib/auth/authorized-outbound-fetch";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import type { SafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { insertTestSkill } from "@/api/tests/helpers/agent-skill-db";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import { installSkill } from "./install";
import {
  createSkillPackageFetchContext,
  fetchSkillPackageFromUrl,
} from "./skill-package";

let testDb: TestDatabase;
let ids: TestIds;
const skillIds: SafeId<"agentSkill">[] = [];

beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
});

afterAll(async () => {
  if (skillIds.length > 0) {
    await testDb.delete(agentSkills).where(inArray(agentSkills.id, skillIds));
  }
  await releaseRlsFixture();
});

const serveSkillFile =
  (source: string): typeof safeOutboundFetchBytes =>
  async () =>
    Result.ok({
      body: new TextEncoder().encode(source).buffer,
      headers: new Headers({ "content-type": "text/markdown" }),
      ok: true,
      status: 200,
    });

const fetchPackage = async (url: string, source: string) => {
  const fetched = await fetchSkillPackageFromUrl(
    url,
    createSkillPackageFetchContext({
      fetchBytes: serveSkillFile(source),
      limits: { deadlineAt: Date.now() + 30_000, maxRequests: 4 },
      permit: grantThirdPartyOutboundPermit(),
    }),
  );
  if (Result.isError(fetched)) {
    return panic(
      `Expected the skill package to parse: ${fetched.error.message}`,
    );
  }
  return fetched.value;
};

describe("installing a skill fetched from a URL", () => {
  test("installing the same URL package again returns the installed skill", async () => {
    const name = `replayed-${Bun.randomUUIDv7().slice(-12)}`;
    const parsed = await fetchPackage(
      `https://skills.example/${name}/SKILL.md`,
      `---\nname: ${name}\ndescription: Replayed import.\n---\n\nFollow the steps.`,
    );
    const safeDb = asTestRaw<SafeDb>(
      createSafeDb(testDb, [], ids.orgA, ids.userA1),
    );
    const install = async () =>
      await installSkill({
        use: INSTALLED_SKILL_USE,
        memberRole: sessionMemberRole("owner"),
        origin: "url",
        parsed,
        recordAuditEvent: async () => undefined,
        safeDb,
        scope: "private",
        session: { activeOrganizationId: ids.orgA },
        user: { id: ids.userA1 },
      });

    const first = await install();
    if (Result.isError(first)) {
      throw first.error;
    }
    skillIds.push(first.value.id);
    const second = await install();
    if (Result.isError(second)) {
      throw second.error;
    }

    expect(parsed.urlReplayIdentity).toBe("content-hash");
    expect(second.value.id).toBe(first.value.id);
    expect(
      await testDb.$count(
        agentSkills,
        and(
          eq(agentSkills.organizationId, ids.orgA),
          eq(agentSkills.slug, name),
        ),
      ),
    ).toBe(1);
  });

  test("a skill whose stored hash predates the current formula re-imports as unchanged", async () => {
    const name = `stored-hash-${Bun.randomUUIDv7().slice(-12)}`;
    const body = "Follow the stored steps.";
    const parsed = await fetchPackage(
      `https://skills.example/${name}/SKILL.md`,
      `---\nname: ${name}\ndescription: Stored before the hash covered everything.\n---\n\n${body}`,
    );
    const install = async () =>
      await installSkill({
        use: INSTALLED_SKILL_USE,
        memberRole: sessionMemberRole("owner"),
        origin: "url",
        parsed,
        recordAuditEvent: async () => undefined,
        safeDb: asTestRaw<SafeDb>(
          createSafeDb(testDb, [], ids.orgA, ids.userA1),
        ),
        scope: "private",
        session: { activeOrganizationId: ids.orgA },
        user: { id: ids.userA1 },
      });
    const first = await install();
    if (Result.isError(first)) {
      throw first.error;
    }
    skillIds.push(first.value.id);
    // A hash of the body alone, as rows written under an earlier formula hold.
    await testDb
      .update(agentSkills)
      .set({
        contentHash: hashSha256Hex(body),
      })
      .where(eq(agentSkills.id, first.value.id));

    const second = await install();

    if (Result.isError(second)) {
      throw second.error;
    }
    expect(second.value.id).toBe(first.value.id);
  });
});

test.each(["private", "team"] as const)(
  "copy import selects a free %s slug and leaves a bound command in place",
  async (scope) => {
    const slug = `notice-${Bun.randomUUIDv7().slice(-10)}`;
    const original = await insertTestSkill(testDb, {
      organizationId: ids.orgA,
      userId: scope === "team" ? ids.userA1 : ids.userAdmin,
      scope,
      slug,
      binding: { boundWorkspaceId: ids.wsA1, boundClientId: null },
    });
    skillIds.push(original);
    await testDb
      .update(agentSkills)
      .set({ command: slug })
      .where(eq(agentSkills.id, original));
    const parsed = await fetchPackage(
      `https://skills.example/${slug}/SKILL.md`,
      `---\nname: ${slug}\ndescription: Check terms.\n---\n\nRead the terms.`,
    );
    const safeDb = asTestRaw<SafeDb>(
      createSafeDb(testDb, [], ids.orgA, ids.userAdmin),
    );
    const copy = await installSkill({
      use: INSTALLED_SKILL_USE,
      memberRole: sessionMemberRole("owner"),
      origin: "url",
      parsed: {
        ...parsed,
        identity: { slug, displayName: slug, command: slug },
      },
      recordAuditEvent: async () => undefined,
      safeDb,
      scope,
      session: { activeOrganizationId: ids.orgA },
      user: { id: ids.userAdmin },
      onSlugTaken: "copy",
    });
    if (Result.isError(copy)) {
      throw copy.error;
    }
    skillIds.push(copy.value.id);
    const [row] = await testDb
      .select({ slug: agentSkills.slug, command: agentSkills.command })
      .from(agentSkills)
      .where(eq(agentSkills.id, copy.value.id));
    expect(row).toEqual({ slug: `${slug}-2`, command: null });
  },
);
