import { describe, expect, test } from "bun:test";

import { toSafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { callerTierOf } from "@/api/tests/helpers/caller-skill-tier";

import { appendCustomSkillEntries } from "./list";

const userId = toSafeId<"user">("user-current");

const organizationId = toSafeId<"organization">("org-current");

describe("appendCustomSkillEntries", () => {
  test("shows enabled team skills to members without a management handle", () => {
    const response: Parameters<typeof appendCustomSkillEntries>[0]["response"] =
      [];

    appendCustomSkillEntries({
      memberRole: sessionMemberRole("member"),
      userId,
      curatedSlugs: new Set(),
      organizationId,
      response,
      skills: [
        {
          description: "Review contracts.",
          enabled: true,
          id: toSafeId<"agentSkill">("skill-team"),
          origin: "authored",
          publication: "published",
          userId,
          invocation: "auto",
          icon: null,
          boundWorkspaceId: null,
          boundClientId: null,
          license: null,
          name: "Contract review",
          scope: "team",
          tier: callerTierOf("view"),
          slug: "contract-review-anthropic",
        },
      ],
    });

    expect(response).toHaveLength(1);
    expect(response[0]).toMatchObject({
      chatSkillId: "skill-team",
      installedSkillId: null,
      slug: "contract-review-anthropic",
    });
  });

  test("prefers a member's private skill over a same-slug team skill", () => {
    const response: Parameters<typeof appendCustomSkillEntries>[0]["response"] =
      [];

    appendCustomSkillEntries({
      memberRole: sessionMemberRole("member"),
      userId,
      curatedSlugs: new Set(),
      organizationId,
      response,
      skills: [
        {
          description: "Team version.",
          enabled: true,
          id: toSafeId<"agentSkill">("skill-team"),
          origin: "authored",
          publication: "published",
          userId,
          invocation: "auto",
          icon: null,
          boundWorkspaceId: null,
          boundClientId: null,
          license: null,
          name: "Review",
          scope: "team",
          tier: callerTierOf("view"),
          slug: "review",
        },
        {
          description: "Private version.",
          enabled: false,
          id: toSafeId<"agentSkill">("skill-private"),
          origin: "authored",
          publication: "published",
          userId,
          invocation: "manual",
          icon: null,
          boundWorkspaceId: toSafeId<"workspace">(
            "0199a1b2-0000-7000-8000-0000000000aa",
          ),
          boundClientId: null,
          license: null,
          name: "Review",
          scope: "private",
          tier: callerTierOf("admin"),
          slug: "review",
        },
      ],
    });

    expect(response).toHaveLength(1);
    expect(response[0]).toMatchObject({
      chatSkillId: "skill-private",
      installedSkillId: "skill-private",
      // The shown row's own settings, not the shadowed team row's.
      binding: "matter",
      invocation: "manual",
      slug: "review",
    });
  });

  test("hides disabled team skills from members", () => {
    const response: Parameters<typeof appendCustomSkillEntries>[0]["response"] =
      [];

    appendCustomSkillEntries({
      memberRole: sessionMemberRole("member"),
      userId,
      curatedSlugs: new Set(),
      organizationId,
      response,
      skills: [
        {
          description: "Unavailable team version.",
          enabled: false,
          id: toSafeId<"agentSkill">("skill-team"),
          origin: "authored",
          publication: "published",
          userId,
          invocation: "auto",
          icon: null,
          boundWorkspaceId: null,
          boundClientId: null,
          license: null,
          name: "Review",
          scope: "team",
          tier: callerTierOf("view"),
          slug: "review",
        },
      ],
    });

    expect(response).toEqual([]);
  });

  test("shows disabled team skills to managers", () => {
    const response: Parameters<typeof appendCustomSkillEntries>[0]["response"] =
      [];

    appendCustomSkillEntries({
      memberRole: sessionMemberRole("admin"),
      userId,
      curatedSlugs: new Set(),
      organizationId,
      response,
      skills: [
        {
          description: "Manageable team version.",
          enabled: false,
          id: toSafeId<"agentSkill">("skill-team"),
          origin: "authored",
          publication: "published",
          userId,
          invocation: "auto",
          icon: null,
          boundWorkspaceId: null,
          boundClientId: null,
          license: null,
          name: "Review",
          scope: "team",
          tier: callerTierOf("admin"),
          slug: "review",
        },
      ],
    });

    expect(response).toHaveLength(1);
    expect(response[0]).toMatchObject({
      enabled: false,
      installedSkillId: "skill-team",
      slug: "review",
    });
  });

  test("tells the organization's own skills from the ones stella added", () => {
    const response: Parameters<typeof appendCustomSkillEntries>[0]["response"] =
      [];
    const skill = {
      description: "Review contracts.",
      tier: callerTierOf("admin"),
      enabled: true,
      userId,
      invocation: "auto",
      icon: null,
      boundWorkspaceId: null,
      boundClientId: null,
      license: null,
      name: "Contract review",
      scope: "team",
    } as const;

    appendCustomSkillEntries({
      memberRole: sessionMemberRole("owner"),
      userId,
      curatedSlugs: new Set(),
      organizationId,
      response,
      skills: [
        {
          ...skill,
          id: toSafeId<"agentSkill">("skill-own"),
          origin: "authored",
          publication: "published",
          slug: "own",
        },
        {
          ...skill,
          enabled: false,
          id: toSafeId<"agentSkill">("skill-waiting"),
          origin: "authored",
          publication: "unpublished",
          slug: "waiting",
        },
        {
          ...skill,
          id: toSafeId<"agentSkill">("skill-starter"),
          origin: "default",
          publication: "published",
          slug: "starter",
        },
      ],
    });

    expect(response.map(({ ownSkill, slug }) => [slug, ownSkill])).toEqual([
      ["own", { published: true }],
      ["waiting", { published: false }],
      ["starter", null],
    ]);
  });
});
