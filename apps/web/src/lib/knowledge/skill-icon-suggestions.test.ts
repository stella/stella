import { describe, expect, test } from "bun:test";

import { DEFAULT_SKILL_ICON, SKILL_ICONS } from "@stll/api-contract/skill-icon";

import {
  skillIconSearchWords,
  suggestSkillIcons,
} from "./skill-icon-suggestions";

describe("suggested skill icons", () => {
  test("a lease review leads with the lease, and nothing repeats", () => {
    const icons = suggestSkillIcons({
      description:
        "Reviews a commercial lease: who can leave early, who pays for repairs, and what wording to propose.",
      name: "Commercial lease review",
    });
    expect(icons[0]).toBe("lease");
    expect(icons).toHaveLength(5);
    expect(new Set(icons).size).toBe(icons.length);
  });

  test("a skill no word fits gets no suggestion, and the common icon is never one", () => {
    expect(
      suggestSkillIcons({
        description: "Short sentences, active voice, no Latin.",
        name: "Plain style",
      }),
    ).toEqual([]);
    for (const name of SKILL_ICONS) {
      expect(suggestSkillIcons({ description: "", name })).not.toContain(
        DEFAULT_SKILL_ICON,
      );
    }
  });

  test("every word of every icon finds that icon in its language", () => {
    for (const icon of SKILL_ICONS) {
      for (const word of skillIconSearchWords(icon)) {
        const found = SKILL_ICONS.filter((other) =>
          skillIconSearchWords(other).includes(word),
        );
        // A word several icons share may leave one out of five, no more.
        if (found.length <= 5) {
          expect(suggestSkillIcons({ description: "", name: word })).toContain(
            icon,
          );
        }
      }
    }
  });

  test("inflected and article forms count, longer unrelated words do not", () => {
    const first = (name: string) =>
      suggestSkillIcons({ description: "", name })[0];
    expect(first("Lease agreement")).toBe("lease");
    expect(first("Patents")).toBe("invention");
    expect(first("مراجعة الإيجار")).toBe("lease");
    expect(first("Kontrola nájemních smluv")).toBe("lease");
    expect(first("Kündigungen prüfen")).toBe("employment");
    expect(first("Révision des baux commerciaux")).toBe("lease");
    expect(first("Podsumowanie wyroków")).toBe("summary");
    expect(first("Taxi rides")).toBeUndefined();
  });
});
