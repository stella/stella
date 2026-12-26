import { describe, expect, test } from "bun:test";

import {
  personListKey,
  personQuery,
  settledDraft,
  withBody,
  withPerson,
} from "./comment-draft";
import type { CommentContent } from "./comments";

const EVA = { userId: "eva", name: "Eva Nová" };
const JAN = { userId: "jan", name: "Jan" };

const named = ({ body, mentions }: CommentContent) =>
  mentions.map(({ end, start, userId }) => [userId, body.slice(start, end)]);

/** Types `@` and picks the person at the end of the draft. */
const mention = (draft: CommentContent, person: typeof EVA) => {
  const body = `${draft.body}@${person.name.slice(0, 1)}`;
  const typed = withBody(draft, body, body.length);
  const query = personQuery(typed, typed.body.length);
  if (query === null) {
    throw new TypeError("the picker did not open");
  }
  return withPerson(typed, query, person).draft;
};

const EMPTY: CommentContent = { body: "", mentions: [] };

describe("a comment being written on a phone", () => {
  test("@ after a space asks for a person, one inside a word or a chosen name does not", () => {
    const at = (body: string) =>
      personQuery({ body, mentions: [] }, body.length);
    expect(at("Ask @ev")).toEqual({ start: 4, query: "ev" });
    expect(at("@")).toEqual({ start: 0, query: "" });
    expect(at("eva@example")).toBeNull();
    const chosen = mention(EMPTY, JAN);
    expect(personQuery(chosen, 4)).toBeNull();
  });

  test("mentions stay on their names wherever the words around them change", () => {
    const both = mention(mention(EMPTY, EVA), JAN);
    const all = [
      ["eva", "@Eva Nová"],
      ["jan", "@Jan"],
    ];
    expect(named(both)).toEqual(all);
    for (const body of [
      `Hello ${both.body}`,
      both.body.replace(" @Jan", " and @Jan"),
      `${both.body}\n@later`,
    ]) {
      const changed = withBody(both, body, undefined);
      expect(changed.body).toBe(body);
      expect(named(changed)).toEqual(all);
    }
  });

  test("a name whose letters change names nobody any more", () => {
    const both = mention(mention(EMPTY, EVA), JAN);
    expect(named(withBody(both, both.body.replace("Nová", "Nov"), 8))).toEqual([
      ["jan", "@Jan"],
    ]);
    expect(withBody(both, "", 0).mentions).toEqual([]);
  });

  test("a draft is stored without the space around it", () => {
    const draft = settledDraft(withBody(mention(EMPTY, JAN), "  @Jan ", 2));
    expect(draft.body).toBe("@Jan");
  });

  test("deleting one of two people with the same name keeps the other", () => {
    const first = { userId: "first", name: "Jan Dvořák" };
    const second = { userId: "second", name: "Jan Dvořák" };
    const both = mention(mention(EMPTY, first), second);
    const one = "@Jan Dvořák ";
    expect(named(withBody(both, one, 0))).toEqual([["second", "@Jan Dvořák"]]);
    expect(named(withBody(both, one, one.length))).toEqual([
      ["first", "@Jan Dvořák"],
    ]);
  });

  test("an @ typed in front of a name moves the name along", () => {
    const one = mention(EMPTY, JAN);
    expect(withBody(one, `@${one.body}`, 1).mentions).toEqual([
      { userId: "jan", start: 1, end: 5 },
    ]);
  });

  test("a name stored with a space at its end is named without it", () => {
    const draft = settledDraft(mention(EMPTY, { userId: "eva", name: "Eva " }));
    expect(draft.body).toBe("@Eva");
    expect(named(draft)).toEqual([["eva", "@Eva"]]);
  });
});

test("the open list of people takes the keys that work it, and leaves the rest", () => {
  const press = (key: string, list = {}) =>
    personListKey({
      active: 0,
      key,
      pending: false,
      shiftKey: false,
      shown: 3,
      ...list,
    });
  expect(press("ArrowDown", { active: 2 })).toEqual({ type: "mark", index: 0 });
  expect(press("ArrowUp")).toEqual({ type: "mark", index: 2 });
  expect(press("Enter")).toEqual({ type: "choose" });
  expect(press("Tab")).toEqual({ type: "choose" });
  expect(press("Enter", { shiftKey: true })).toEqual({ type: "leave" });
  expect(press("Escape", { shown: 0 })).toEqual({ type: "close" });
  expect(press("Enter", { pending: true, shown: 0 })).toEqual({ type: "stay" });
  expect(press("Enter", { shown: 0 })).toEqual({ type: "leave" });
  expect(press("a")).toEqual({ type: "leave" });
});
