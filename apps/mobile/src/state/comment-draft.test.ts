import { describe, expect, test } from "bun:test";

import type { CommentContent } from "@stll/api-contract/comments";

import {
  personQuery,
  settledDraft,
  withBody,
  withPerson,
} from "./comment-draft";

const EVA = { userId: "eva", name: "Eva Nová" };
const JAN = { userId: "jan", name: "Jan" };

const named = ({ body, mentions }: CommentContent) =>
  mentions.map(({ end, start, userId }) => [userId, body.slice(start, end)]);

/** Types `@` and picks the person at the end of the draft. */
const mention = (draft: CommentContent, person: typeof EVA) => {
  const typed = withBody(
    draft,
    `${draft.body}@${person.name.slice(0, 1)}`,
    draft.body.length,
  );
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
      const changed = withBody(both, body, both.body.length);
      expect(changed.body).toBe(body);
      expect(named(changed)).toEqual(all);
    }
  });

  test("a name whose letters change names nobody any more", () => {
    const both = mention(mention(EMPTY, EVA), JAN);
    expect(named(withBody(both, both.body.replace("Nová", "Nov"), 8))).toEqual([
      ["jan", "@Jan"],
    ]);
    expect(withBody(both, "", both.body.length).mentions).toEqual([]);
  });

  test("a draft is stored without the space around it", () => {
    const draft = settledDraft(withBody(mention(EMPTY, JAN), "  @Jan ", 0));
    expect(draft.body).toBe("@Jan");
  });

  test("deleting one of two people with the same name keeps the other", () => {
    const first = { userId: "first", name: "Jan Novák" };
    const second = { userId: "second", name: "Jan Novák" };
    const both = mention(mention(EMPTY, first), second);
    const one = "@Jan Novák ";
    expect(named(withBody(both, one, one.length))).toEqual([
      ["second", "@Jan Novák"],
    ]);
    expect(named(withBody(both, one, both.body.length))).toEqual([
      ["first", "@Jan Novák"],
    ]);
  });

  test("a name stored with a space at its end is named without it", () => {
    const draft = settledDraft(mention(EMPTY, { userId: "eva", name: "Eva " }));
    expect(draft.body).toBe("@Eva");
    expect(named(draft)).toEqual([["eva", "@Eva"]]);
  });
});
