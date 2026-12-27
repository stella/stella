import { expect, test } from "bun:test";
import * as v from "valibot";

import { newChatSearch, resolveChatLink } from "./chat-skill-link";

const matter = "10000000-0000-4000-8000-000000000001";
const skill = "a".repeat(64);
const entry = {
  chat: { id: skill, workspaceId: matter },
  installedId: "20000000-0000-4000-8000-000000000002",
  needs: null,
  name: "Review",
  description: "Review an agreement",
  slug: "review",
};
const link = { matter, skill };
const refused = { type: "unavailable" } as const;

test("the current menu supplies the selected skill and matter", async () => {
  expect(
    await resolveChatLink(v.parse(newChatSearch, link), async (workspaceId) => {
      expect(workspaceId).toBe(matter);
      return { skills: [entry], unavailableHere: [], unavailable: [] };
    }),
  ).toEqual({
    type: "selected",
    workspaceId: matter,
    activeSkill: {
      skillId: entry.installedId,
      skillName: entry.slug,
      skillDisplayName: entry.name,
    },
  });
});

test("a foreign matter, removed skill, different organization and unavailable tool give the same empty chat", async () => {
  expect(
    await resolveChatLink(link, async () => {
      throw new Error("Access denied");
    }),
  ).toEqual(refused);
  for (const menu of [
    { skills: [], unavailableHere: [], unavailable: [] },
    {
      skills: [{ ...entry, chat: { id: "b".repeat(64), workspaceId: matter } }],
      unavailableHere: [],
      unavailable: [],
    },
    {
      skills: [entry],
      unavailableHere: [],
      unavailable: [{ skillId: entry.installedId }],
    },
    {
      skills: [entry],
      unavailableHere: [{ skillId: entry.installedId }],
      unavailable: [],
    },
  ]) {
    expect(await resolveChatLink(link, async () => menu)).toEqual(refused);
  }
  expect(
    await resolveChatLink(
      { ...link, matter: "10000000-0000-4000-8000-000000000003" },
      async () => ({ skills: [entry], unavailableHere: [], unavailable: [] }),
    ),
  ).toEqual(refused);
});

test("ordinary new chats and malformed links never request a menu", async () => {
  let reads = 0;
  const read = async () => {
    reads += 1;
    return { skills: [], unavailableHere: [], unavailable: [] };
  };
  expect(await resolveChatLink(v.parse(newChatSearch, {}), read)).toEqual({
    type: "empty",
  });
  for (const search of [
    { matter },
    { skill: "name" },
    { skill, matter: "bad" },
    { skill: [skill] },
    { skill: null },
  ]) {
    expect(await resolveChatLink(v.parse(newChatSearch, search), read)).toEqual(
      refused,
    );
  }
  expect(reads).toBe(0);
});

test("a built-in in a global chat has no installed id", async () => {
  const builtIn = {
    ...entry,
    installedId: null,
    chat: { id: skill, workspaceId: null },
  };
  expect(
    await resolveChatLink({ skill }, async () => ({
      skills: [builtIn],
      unavailableHere: [],
      unavailable: [],
    })),
  ).toEqual({
    type: "selected",
    workspaceId: null,
    activeSkill: { skillName: entry.slug, skillDisplayName: entry.name },
  });
});
