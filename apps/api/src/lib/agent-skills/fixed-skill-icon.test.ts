import { describe, expect, test } from "bun:test";

import { isFixedSkillIcon } from "@stll/api-contract/skill-icon";
import { loadCatalogue } from "@stll/catalogue";
import { STARTER_SKILLS } from "@stll/skills/starter-skills";

import { skillIconOf } from "@/api/lib/agent-skills/fixed-skill-icon";

const catalogueSkills = loadCatalogue().flatMap((entry) =>
  entry.kind === "skill" ? [entry] : [],
);

describe("the sign of a skill stella brings", () => {
  test("every one has its own, never the common one", () => {
    const own = [
      ...STARTER_SKILLS.map(({ icon, slug }) => [slug, icon] as const),
      ...catalogueSkills.map(
        ({ skillIcon, slug }) => [slug, skillIcon] as const,
      ),
    ];
    expect(own.length).toBeGreaterThan(STARTER_SKILLS.length);
    expect(own.filter(([, icon]) => !isFixedSkillIcon(icon))).toEqual([]);
  });

  test("shows also where a member already holds the skill", () => {
    for (const { icon, slug } of STARTER_SKILLS) {
      expect(skillIconOf({ icon: null, origin: "default", slug })).toBe(icon);
    }
    for (const { skillIcon, slug } of catalogueSkills) {
      expect<string>(skillIconOf({ icon: null, origin: "bundled", slug })).toBe(
        skillIcon,
      );
    }
  });

  test("gives way to the icon a person picked, also the common one", () => {
    const [{ slug }] = STARTER_SKILLS;
    for (const icon of ["lease", "cap"] as const) {
      expect(skillIconOf({ icon, origin: "default", slug })).toBe(icon);
    }
  });

  test("is not lent to a member's own skill under the same slug", () => {
    const [{ slug }] = STARTER_SKILLS;
    expect(skillIconOf({ icon: null, origin: "authored", slug })).toBe("cap");
  });
});
