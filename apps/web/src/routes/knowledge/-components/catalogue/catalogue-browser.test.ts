import { describe, expect, test } from "bun:test";

import {
  type CatalogueSkill,
  getEditableSkillId,
} from "@/lib/knowledge/catalogue-types";

import { catalogueRemoval } from "./catalogue-removal.logic";
import { getToolDetailPayload } from "./tool-detail";

describe("getToolDetailPayload", () => {
  test("uses the chat skill id when no edit handle is available", () => {
    const payload = getToolDetailPayload(
      skillEntry({
        chatSkillId: "skill-team",
        skillIcon: "lease",
        installedSkillId: null,
        editableSkillId: null,
      }),
      "org-1",
    );

    expect(payload.iconHint.skillIcon).toBe("lease");
    expect(payload.activeSkill).toEqual({
      skillDisplayName: "Review Skill",
      skillId: "skill-team",
      skillName: "review",
    });
  });

  test("does not treat the edit handle as chat-readable by itself", () => {
    const payload = getToolDetailPayload(
      skillEntry({
        chatSkillId: null,
        editableSkillId: "skill-edit",
      }),
      "org-1",
    );

    expect(payload.activeSkill).toBeUndefined();
  });
});

test("an editor can open an installed skill without being able to remove it", () => {
  const entry = skillEntry({
    editableSkillId: "skill-edit",
    installedSkillId: null,
  });
  expect(getEditableSkillId(entry)).toBe("skill-edit");
  expect(catalogueRemoval(entry)).toBe("none");
});

test("chat access alone does not open the skill editor", () => {
  expect(
    getEditableSkillId(skillEntry({ chatSkillId: "skill-team" })),
  ).toBeNull();
});

const skillEntry = (overrides: Partial<CatalogueSkill>): CatalogueSkill => ({
  author: "Stella",
  chatSkillId: null,
  cost: "free",
  description: "Review skill.",
  displayName: "Review Skill",
  enabled: true,
  icon: null,
  installState: "installed",
  installedConnectorSlug: null,
  editableSkillId: null,
  installedSkillId: null,
  invocation: null,
  binding: null,
  ownSkill: null,
  skillIcon: null,
  isLocked: false,
  isRecommendedForOrg: false,
  jurisdictions: [],
  kind: "skill",
  license: "MIT",
  setup: "none",
  slug: "review",
  tags: [],
  ...overrides,
});
