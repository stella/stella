import { describe, expect, test } from "bun:test";

import {
  commentFieldActions,
  EMPTY_COMMENT_FIELD,
  personQuery,
  readCommentField,
  settledDraft,
  withBody,
  withPerson,
} from "./comment-draft";
import type { CommentFieldState } from "./comment-draft";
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
  const typed: CommentContent = { body: "Ask @", mentions: [] };
  const press = (
    key: string,
    {
      shiftKey = false,
      ...list
    }: {
      active?: number;
      composing?: boolean;
      pending?: boolean;
      shiftKey?: boolean;
      shown?: (typeof EVA)[];
    } = {},
  ) => {
    let state: CommentFieldState = {
      ...EMPTY_COMMENT_FIELD,
      held: typed,
      caret: 5,
      active: list.active ?? 0,
    };
    let kept = 0;
    const { asked, draft } = readCommentField(state, typed.body);
    const { takeKey } = commentFieldActions({
      active: state.active,
      asked,
      draft,
      flush: (change) => change(),
      onWrite: () => undefined,
      pending: list.pending ?? false,
      readField: () => null,
      setState: (change) => {
        state = change(state);
      },
      shown: list.shown ?? [EVA, JAN, { userId: "ota", name: "Ota" }],
    });
    const taken = takeKey({
      key,
      nativeEvent: { isComposing: list.composing ?? false },
      preventDefault: () => {
        kept += 1;
      },
      shiftKey,
      stopPropagation: () => {
        kept += 1;
      },
    });
    // A key the list took neither reaches the words nor sends the comment.
    expect(kept).toBe(taken ? 2 : 0);
    const { active, dismissedAt, held } = state;
    return { taken, active, dismissedAt, body: held.body };
  };
  const same = { active: 0, dismissedAt: null, body: typed.body };
  expect(press("ArrowDown", { active: 2 })).toEqual({ ...same, taken: true });
  expect(press("ArrowUp")).toEqual({ ...same, taken: true, active: 2 });
  expect(press("Enter")).toMatchObject({ taken: true, body: "Ask @Eva Nová " });
  expect(press("Tab", { active: 1 })).toMatchObject({ body: "Ask @Jan " });
  expect(press("Escape", { shown: [] })).toMatchObject({ dismissedAt: 4 });
  expect(press("Enter", { pending: true, shown: [] })).toEqual({
    ...same,
    taken: true,
  });
  const left = { ...same, taken: false };
  expect(press("Enter", { shiftKey: true })).toEqual(left);
  expect(press("Enter", { composing: true })).toEqual(left);
  expect(press("Enter", { shown: [] })).toEqual(left);
  expect(press("a")).toEqual(left);
});
