import { describe, expect, test } from "bun:test";

import { SKILL_PROPOSAL_COMMENTS_MAX } from "@stll/api-contract/agent-skills";

import { toSafeId } from "@/lib/safe-id";

import type { SkillCommentRow } from "./skill-history.logic";
import {
  chooseNotes,
  findPassage,
  noteHighlights,
  placeNotes,
  publishedPassage,
} from "./skill-notes.logic";

const FRONTMATTER = "---\nname: lease\ndescription: Check a lease.\n---\n\n";
const REVISION = toSafeId<"agentSkillRevision">(
  "00000000-0000-4000-8000-000000000001",
);

const comment = (
  number: number,
  change: Partial<SkillCommentRow> = {},
): SkillCommentRow => ({
  id: toSafeId<"agentSkillComment">(
    `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`,
  ),
  anchorText: "rent",
  authorId: "author",
  body: `Note ${String(number)}`,
  createdAt: "2026-01-01T00:00:00Z",
  proposalId: null,
  rangeEnd: 4,
  rangeStart: 0,
  resolvedAt: null,
  resolvedBy: null,
  revisionId: REVISION,
  ...change,
});

describe("the place of a passage", () => {
  test("is known only where the text has it exactly once", () => {
    expect(findPassage("Check the rent.", "rent")).toEqual({
      type: "once",
      start: 10,
      end: 14,
    });
    expect(findPassage("Check the term.", "rent")).toEqual({ type: "none" });
    expect(findPassage("rent and rent", "rent")).toEqual({ type: "several" });
    // Two places that overlap are still two.
    expect(findPassage("anana", "ana")).toEqual({ type: "several" });
    expect(findPassage("anything", "")).toEqual({ type: "none" });
  });

  test("in the published body counts what the editor hides", () => {
    for (const newline of ["\n", "\r\n"]) {
      const body = `${FRONTMATTER}Read\nthe rent.\nStop.`.replaceAll(
        "\n",
        () => newline,
      );
      const match = publishedPassage(body, "the rent.\nStop");
      expect(match.type).toBe("once");
      expect(match.type === "once" && body.slice(match.start, match.end)).toBe(
        `the rent.${newline}Stop`,
      );
    }
  });

  test("ignores the description, which is no part of the text", () => {
    const body = `${FRONTMATTER}Check a lease.`;
    const match = publishedPassage(body, "Check a lease.");
    expect(match).toEqual({
      type: "once",
      start: FRONTMATTER.length,
      end: body.length,
    });
  });
});

test("notes stay listed whatever became of their passage, open ones first", () => {
  const placed = placeNotes(
    [
      comment(1, { resolvedAt: "2026-01-02T00:00:00Z" }),
      comment(2),
      comment(3, { anchorText: "deposit" }),
      comment(4, { anchorText: "twice" }),
      comment(5, {
        proposalId: toSafeId<"agentSkillProposal">(
          "00000000-0000-4000-8000-000000000009",
        ),
      }),
    ],
    `${FRONTMATTER}The rent, twice and twice.`,
  );
  expect(placed.map(({ body, place }) => [body, place])).toEqual([
    ["Note 2", "text"],
    ["Note 3", "changed"],
    ["Note 4", "changed"],
    ["Note 5", "proposal"],
    ["Note 1", "text"],
  ]);
});

test("only open notes on a passage found once are marked, wherever it moves", () => {
  const find = noteHighlights(
    [
      comment(1),
      comment(2, { anchorText: "gone" }),
      comment(3, {
        anchorText: "lease",
        resolvedAt: "2026-01-02T00:00:00Z",
      }),
    ],
    "term",
  );
  expect(
    find("rent term lease").map(({ start, end, state }) => [start, end, state]),
  ).toEqual([
    [0, 4, "rest"],
    [5, 9, "active"],
  ]);
  expect(find("The rent").map(({ start }) => start)).toEqual([4]);
  expect(find("rent rent")).toEqual([]);
});

describe("the notes a proposal takes up", () => {
  const notes = (count: number) =>
    placeNotes(
      Array.from({ length: count }, (_, index) => comment(index + 1)),
      "rent",
    );

  test("are all open ones while they fit", () => {
    const choice = chooseNotes(notes(SKILL_PROPOSAL_COMMENTS_MAX), null);
    expect(choice.isPicking).toBe(false);
    expect(choice.chosen).toHaveLength(SKILL_PROPOSAL_COMMENTS_MAX);
  });

  test("are the person's choice once more are open than fit", () => {
    const many = notes(SKILL_PROPOSAL_COMMENTS_MAX + 3);
    const offered = chooseNotes(many, null);
    expect(offered.isPicking).toBe(true);
    expect(offered.candidates).toHaveLength(SKILL_PROPOSAL_COMMENTS_MAX + 3);
    expect(offered.chosen).toHaveLength(SKILL_PROPOSAL_COMMENTS_MAX);
    const last = many.at(-1);
    expect(
      chooseNotes(many, new Set([last?.id ?? ""])).chosen.map(({ id }) => id),
    ).toEqual(last === undefined ? [] : [last.id]);
  });
});
