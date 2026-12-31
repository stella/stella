import { describe, expect, test } from "bun:test";

import { emailSkillNeed, toEmailSkills } from "@/api/handlers/ai/email-skills";
import type { ChatSkillChoice } from "@/api/lib/agent-skills/skills";
import { toSafeId } from "@/api/lib/branded-types";

const installed = ({
  command = null,
  id,
  name,
  scope,
}: {
  command?: string | null;
  id: string;
  name: string;
  scope: "private" | "team";
}): ChatSkillChoice => ({
  command,
  description: `What ${name} does.`,
  displayName: name.toUpperCase(),
  id: toSafeId<"agentSkill">(id),
  requiresTools: false,
  long: false,
  icon: "court",
  name,
  scope,
  source: "installed",
});

const builtIn: ChatSkillChoice = {
  description: "What shipped does.",
  displayName: "Shipped",
  requiresTools: true,
  name: "playbook-builder",
  source: "built-in",
};

const selection = {
  organizationId: "firm",
  userId: "member",
  workspaceId: "matter",
};

describe("the add-in's skills", () => {
  test("stand in the order of the chat's own menu", () => {
    const skills = toEmailSkills(
      [
        installed({ id: "1", name: "a-team", scope: "team" }),
        builtIn,
        installed({ id: "2", name: "z-mine", scope: "private" }),
        installed({
          command: "reply",
          id: "3",
          name: "z-reply",
          scope: "team",
        }),
      ],
      new Set(),
      selection,
    );

    expect(skills.map(({ slug }) => slug)).toEqual([
      "z-reply",
      "playbook-builder",
      "z-mine",
      "a-team",
    ]);
  });

  test("say what keeps them from running in the pane", () => {
    const skills = toEmailSkills(
      [
        installed({ id: "1", name: "plain", scope: "team" }),
        installed({ id: "2", name: "reads-files", scope: "team" }),
        builtIn,
      ],
      new Set(["2"]),
      selection,
    );

    expect(
      skills.map(({ description, name, needs, slug }) => ({
        description,
        name,
        needs,
        slug,
      })),
    ).toEqual([
      {
        description: "What shipped does.",
        name: "Shipped",
        needs: "tools",
        slug: "playbook-builder",
      },
      {
        description: "What plain does.",
        name: "PLAIN",
        needs: null,
        slug: "plain",
      },
      {
        description: "What reads-files does.",
        name: "READS-FILES",
        needs: "files",
        slug: "reads-files",
      },
    ]);
  });

  test("a skill with tools and files names the tools", () => {
    expect(emailSkillNeed({ requiresTools: true, readsMore: true })).toBe(
      "tools",
    );
  });
});

test("a link selects only the same skill for this member, firm and matter", () => {
  const skill = installed({ id: "1", name: "review", scope: "team" });
  const ids = (scope: typeof selection) =>
    toEmailSkills([skill, builtIn], new Set(), scope).map(
      (entry) => entry.chat.id,
    );
  const original = ids(selection);
  expect(new Set(original).size).toBe(2);
  expect(ids(selection)).toEqual(original);
  for (const key of ["organizationId", "userId", "workspaceId"]) {
    for (const id of ids({ ...selection, [key]: "other" })) {
      expect(original).not.toContain(id);
    }
  }
  const replacement = installed({ id: "2", name: "review", scope: "team" });
  expect(original).not.toContain(
    toEmailSkills([replacement], new Set(), selection)[0]?.chat.id,
  );
});
