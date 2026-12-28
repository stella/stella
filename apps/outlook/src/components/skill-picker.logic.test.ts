import { expect, test } from "bun:test";

import { typedSkillSlash, withoutSlash } from "@/components/skill-picker.logic";

/** Types "/" into `before|after`, the bar being the caret. */
const typeSlash = (text: string) => {
  const caret = text.indexOf("|");
  const previous = text.replace("|", "");
  const next = `${previous.slice(0, caret)}/${previous.slice(caret)}`;
  return typedSkillSlash({ caret: caret + 1, next, previous });
};

test("a slash on its own opens the skills", () => {
  expect(typeSlash("|")).toBe(0);
  expect(typeSlash("Check this |")).toBe(11);
  expect(typeSlash("Line\n|")).toBe(5);
  expect(typeSlash("| the rent")).toBe(0);
});

test("a slash inside a word, a date or an address is text", () => {
  expect(typeSlash("and|")).toBeNull();
  expect(typeSlash("1|2")).toBeNull();
  expect(typeSlash("https:|")).toBeNull();
});

test("text pasted or put back by undo opens nothing", () => {
  expect(typedSkillSlash({ caret: 5, next: "see /", previous: "" })).toBeNull();
  expect(typedSkillSlash({ caret: 0, next: "/", previous: "" })).toBeNull();
  expect(typedSkillSlash({ caret: null, next: "/", previous: "" })).toBeNull();
  expect(typedSkillSlash({ caret: 1, next: "/", previous: "//" })).toBeNull();
});

test("picking takes that slash away and nothing else", () => {
  expect(withoutSlash("Check / the rent", 6)).toBe("Check  the rent");
  expect(withoutSlash("Changed meanwhile", 3)).toBe("Changed meanwhile");
});
