import { describe, expect, spyOn, test } from "bun:test";

import { ADMITTED_PROVISION_PROFILES } from "@stll/legal-atlas/provision-citation-profiles";

import { readProvisionActContexts } from "./provision-act-context";

const read = (text: string) =>
  readProvisionActContexts({
    text,
    evidence: "prose",
    profile: ADMITTED_PROVISION_PROFILES.CZE,
    scope: null,
    citedOn: "2026-01-01",
  });

describe("the act named beside a reference", () => {
  test("grows linearly with the references of a list", () => {
    const matchesOf = (times: number): number => {
      const text = `${Array.from(
        { length: times },
        (_, index) => `§ ${String(index + 1)}`,
      ).join(", ")} zákona o vzorech.`;
      const exec = spyOn(RegExp.prototype, "exec");
      try {
        const references = read(text);
        const work = exec.mock.calls.length;
        expect(references).toHaveLength(times);
        expect(
          references.every(({ context }) => context.type === "other_act"),
        ).toBe(true);
        return work;
      } finally {
        exec.mockRestore();
      }
    };
    // The first reading compiles the profile's patterns.
    read("§ 1");
    expect(matchesOf(400)).toBeLessThanOrEqual(2 * matchesOf(200) + 16);
  });

  test("a second name between two references governs the later one", () => {
    const followsAct = (text: string) =>
      read(text).map((reference) => reference.followsAct);
    expect(followsAct("§ 1 OSŘ, jakož i OZ § 3 a § 5.").at(1)).toBe(true);
    expect(followsAct("§ 1 OSŘ, § 3 a § 5.").at(1)).toBe(false);
  });
});
