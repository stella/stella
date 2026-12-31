import { expect, test } from "bun:test";

import {
  suggestedSkillsFrom,
  suggestionsForChat,
} from "./suggested-skills.logic";
import type { SuggestedSkill } from "./use-suggested-skills";

const retry = async () => await Promise.reject(new Error("not called"));
const loadedPage = { type: "items", items: {}, retry } as const;

const skill = {
  id: "skill-1",
  scope: "team",
  name: "Review the lease",
  command: "review-lease",
  slug: "lease-review",
  icon: "cap",
  usage: {
    uses: 0,
    people: 0,
    weekly: Array.from({ length: 13 }, () => 0),
    allTime: { uses: 0, lastUsedAt: null },
  },
  description: "Check the break clause.",
  lastChange: { type: "unknown" },
} satisfies SuggestedSkill;

test("skills still being read are pending, not none", () => {
  expect(
    suggestedSkillsFrom({
      availabilityPending: false,
      hasNextPage: false,
      skills: [],
      view: { type: "pending" },
    }),
  ).toEqual({ type: "pending" });
});

test("the last page waits for skill availability before settling empty", () => {
  const page = { hasNextPage: false, skills: [], view: loadedPage };
  expect(suggestedSkillsFrom({ ...page, availabilityPending: true })).toEqual({
    type: "pending",
  });
  expect(suggestedSkillsFrom({ ...page, availabilityPending: false })).toEqual({
    type: "loaded",
    feedback: loadedPage,
    skills: [],
  });
});

test("a page with nothing to offer stays pending while another page can", () => {
  expect(
    suggestedSkillsFrom({
      availabilityPending: false,
      hasNextPage: true,
      skills: [],
      view: loadedPage,
    }).type,
  ).toBe("pending");
  expect(
    suggestedSkillsFrom({
      availabilityPending: false,
      hasNextPage: false,
      skills: [],
      view: loadedPage,
    }),
  ).toEqual({ type: "loaded", feedback: loadedPage, skills: [] });
});

test("a failed page read settles the suggestions with its error", () => {
  const failedNextPage = {
    ...loadedPage,
    refetchError: new Error("page 2 failed"),
  } as const;
  expect(
    suggestedSkillsFrom({
      availabilityPending: false,
      hasNextPage: true,
      skills: [],
      view: failedNextPage,
    }),
  ).toEqual({ type: "loaded", feedback: failedNextPage, skills: [] });
  const failedRead = {
    type: "error",
    error: new Error("down"),
    retry,
  } as const;
  expect(
    suggestedSkillsFrom({
      availabilityPending: true,
      hasNextPage: false,
      skills: [],
      view: failedRead,
    }),
  ).toEqual({ type: "error", feedback: failedRead });
});

test("found suggestions show even while later pages load", () => {
  expect(
    suggestedSkillsFrom({
      availabilityPending: false,
      hasNextPage: true,
      skills: [skill],
      view: loadedPage,
    }),
  ).toEqual({ type: "loaded", feedback: loadedPage, skills: [skill] });
});

test("suggestions skip hidden, blocked and out-of-scope skills", () => {
  const installed = ["blocked", "hidden", "outside", "ready"].map((id) => ({
    ...skill,
    id,
    slug: id,
    enabled: true,
    origin: "authored" as const,
    updatedBy: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  }));
  expect(suggestionsForChat([{ installed }], undefined)).toEqual([]);
  expect(
    suggestionsForChat([{ installed }], {
      hidden: new Set(["hidden"]),
      blockedHere: new Map([["blocked", []]]),
      catalogIds: new Set(["blocked", "hidden", "ready"]),
    }).map((row) => row.id),
  ).toEqual(["ready"]);
});
