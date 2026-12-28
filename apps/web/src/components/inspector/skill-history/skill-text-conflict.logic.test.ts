import { expect, test } from "bun:test";

import { SKILL_FILE_NAME } from "@stll/skills/format";

import { lastColleague } from "./skill-text-conflict.logic";

const eva = { id: "eva", name: "Eva Nováková" };
const petr = { id: "petr", name: "Petr Horák" };
const draft = {
  editors: [eva, petr],
  files: [{ editorId: petr.id, path: "references/terms.md" }],
  textEditorId: eva.id,
};

test.each([
  { name: "the instructions", path: SKILL_FILE_NAME, expected: eva },
  { name: "the details", path: undefined, expected: eva },
  { name: "another file", path: "references/terms.md", expected: petr },
  { name: "a file the draft leaves alone", path: "a.md", expected: null },
])("the draft names who changed $name", ({ expected, path }) => {
  expect(
    lastColleague({ draft, updatedBy: petr }, { path, userId: "me" }),
  ).toEqual(expected);
});

test("a published skill names its last editor, never the reader", () => {
  const skill = { draft: null, updatedBy: eva };
  expect(lastColleague(skill, { userId: "me" })).toEqual(eva);
  expect(lastColleague(skill, { userId: eva.id })).toBeNull();
});
