import { expect, test } from "bun:test";

import { compareSkillMenuPosition, joinSkillMenu } from "./skill-menu";

test("a person's own skills stand before the team's, each by slug", () => {
  const skills = [
    { id: "1", scope: "team", slug: "a-letter" },
    { id: "3", scope: "private", slug: "z-notes" },
    { id: "2", scope: "private", slug: "z-notes" },
    { id: "4", scope: "built-in", slug: "a-first" },
    { id: "5", scope: "private", slug: "b-reply" },
  ] as const;

  expect(skills.toSorted(compareSkillMenuPosition).map(({ id }) => id)).toEqual(
    ["5", "2", "3", "1", "4"],
  );
});

test("skills with a command come first, then stella's, then the others", () => {
  expect(
    joinSkillMenu({
      builtIn: ["shipped"],
      installed: ["mine", "team"],
      withCommand: ["/reply"],
    }),
  ).toEqual(["/reply", "shipped", "mine", "team"]);
});
