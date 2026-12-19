import { describe, expect, test } from "bun:test";

import {
  outstandingSkillTextWrites,
  rebaseSkillMetadataDraft,
  settleSkillTextWrite,
  type SkillMetadataDraft,
  skillMetadataDraft,
  type SkillTextWrite,
  type SkillTextWrites,
} from "@/routes/knowledge/-components/skill-metadata-draft.logic";

const SKILL_ID = "0199a1b2-0000-7000-8000-000000000001";

const previous = {
  updatedAt: "2026-01-01T00:00:00.000Z",
  command: null,
  description: "Reviews an agreement against the checklist.",
  enabled: false,
  id: SKILL_ID,
  invocation: "auto" as const,
  name: "check-against-rules",
};

// What the server returns after another field was saved or changed elsewhere:
// every field differs from `previous`, so each can show which side won.
const next = {
  updatedAt: "2026-01-01T00:00:01.000Z",
  command: "house-rules",
  description: "Checks clauses against the house rules.",
  enabled: true,
  id: SKILL_ID,
  invocation: "manual" as const,
  name: "Clause review",
};

// Unsaved edits. Each text differs from both snapshots; a two-valued edit can
// only match one of them.
const edits: SkillMetadataDraft = {
  command: "my-review",
  description: "Typed but not yet saved.",
  enabled: true,
  invocation: "manual",
  name: "Typed name",
};

const FIELDS = Object.keys(edits).filter(
  (field): field is keyof SkillMetadataDraft => Object.hasOwn(edits, field),
);

// Every combination of edited fields.
const editedFieldSets: (typeof FIELDS)[number][][] = [[]];
for (const field of FIELDS) {
  for (const set of editedFieldSets.slice()) {
    editedFieldSets.push([...set, field]);
  }
}

describe("rebasing the skill editor draft onto a new snapshot", () => {
  test("keeps edited fields and takes the new snapshot for the rest", () => {
    const shown = skillMetadataDraft(previous);
    const incoming = skillMetadataDraft(next);
    for (const field of FIELDS) {
      expect(edits[field]).not.toBe(shown[field]);
      expect(shown[field]).not.toBe(incoming[field]);
    }
    expect(editedFieldSets).toHaveLength(2 ** FIELDS.length);

    for (const edited of editedFieldSets) {
      const draft = { ...shown };
      for (const field of edited) {
        Object.assign(draft, { [field]: edits[field] });
      }

      const rebased = rebaseSkillMetadataDraft({ draft, next, previous });

      for (const field of FIELDS) {
        expect({ edited, field, value: rebased[field] }).toEqual({
          edited,
          field,
          value: edited.includes(field) ? edits[field] : incoming[field],
        });
      }
    }
  });

  for (const write of [
    { field: "name", raw: next.name, value: next.name },
    { field: "description", raw: next.description, value: next.description },
    { field: "command", raw: next.command, value: next.command },
  ] as const satisfies readonly SkillTextWrite[]) {
    const { field } = write;
    test(`a newer ${field} revert survives its late acknowledgement while other fields refresh`, () => {
      const draft = skillMetadataDraft(previous);
      const pending: SkillTextWrites = {
        [field]: { write, status: { type: "pending" } },
      };
      const saved = settleSkillTextWrite(pending, write, {
        type: "saved",
        updatedAt: next.updatedAt,
      });
      const expected = { ...skillMetadataDraft(next), [field]: draft[field] };
      for (const writes of [pending, saved]) {
        expect(
          rebaseSkillMetadataDraft({ draft, next, previous, writes }),
        ).toEqual(expected);
      }
      expect(outstandingSkillTextWrites(saved, previous)).toBe(saved);
      expect(outstandingSkillTextWrites(saved, next)).toEqual({});
      expect(
        rebaseSkillMetadataDraft({
          draft,
          next: { ...next, id: "another" },
          previous,
          writes: pending,
        }),
      ).toEqual(skillMetadataDraft(next));
    });
  }

  test("versions compare by instant across offsets and fractional precision", () => {
    const write = {
      field: "description",
      raw: next.description,
      value: next.description,
    } as const;
    const saved: SkillTextWrites = {
      description: {
        write,
        status: { type: "saved", updatedAt: "2026-01-01T00:00:01.500Z" },
      },
    };
    for (const updatedAt of [
      "2026-01-01T00:00:01Z",
      "2026-01-01T01:00:01+01:00",
    ]) {
      expect(
        outstandingSkillTextWrites(saved, { ...previous, updatedAt }),
      ).toBe(saved);
    }
    expect(
      outstandingSkillTextWrites(saved, {
        ...next,
        updatedAt: "2025-12-31T23:00:01.500-01:00",
      }),
    ).toEqual({});
  });

  test("a superseded acknowledgement cannot release a newer failed write", () => {
    const write = {
      field: "description",
      raw: previous.description,
      value: previous.description,
    } as const;
    const pending: SkillTextWrites = {
      description: { write, status: { type: "pending" } },
    };
    const failed = settleSkillTextWrite(pending, write, {
      type: "failed",
      outcome: "uncertain",
    });
    expect(outstandingSkillTextWrites(failed, previous)).toBe(failed);
    expect(outstandingSkillTextWrites(failed, next)).toBe(failed);
    const reconciled = settleSkillTextWrite(failed, write, {
      type: "reconciled",
      updatedAt: next.updatedAt,
    });
    expect(outstandingSkillTextWrites(reconciled, previous)).toBe(reconciled);
    expect(outstandingSkillTextWrites(reconciled, next)).toEqual({});
    const unchanged = settleSkillTextWrite(failed, write, {
      type: "reconciled",
      updatedAt: previous.updatedAt,
    });
    expect(outstandingSkillTextWrites(unchanged, previous)).toEqual({});
    expect(
      settleSkillTextWrite(
        failed,
        { ...write },
        {
          type: "saved",
          updatedAt: next.updatedAt,
        },
      ),
    ).toBe(failed);
    expect(
      rebaseSkillMetadataDraft({
        draft: skillMetadataDraft(previous),
        next,
        previous,
        writes: failed,
      }).description,
    ).toBe(previous.description);
  });

  test("an unedited default command follows a renamed skill", () => {
    const draft = skillMetadataDraft(previous);
    const rebased = rebaseSkillMetadataDraft({
      draft: { ...draft, name: "Clause review" },
      next: { ...previous, name: "Clause review" },
      previous,
    });
    expect(rebased.command).toBe("clause-review");
  });

  test("a snapshot of another skill replaces the draft", () => {
    const other = { ...next, id: "0199a1b2-0000-7000-8000-000000000002" };
    const rebased = rebaseSkillMetadataDraft({
      draft: edits,
      next: other,
      previous,
    });
    expect(rebased).toEqual(skillMetadataDraft(other));
  });
});

describe("suggesting a command from the skill name", () => {
  const suggested = (name: string) =>
    skillMetadataDraft({ ...previous, command: null, name }).command;

  test.each([
    ["Clause review", "clause-review"],
    ["Česká dovednost", "ceska-dovednost"],
    ["Prüfung der Verträge", "prufung-der-vertrage"],
    ["Révision des clauses", "revision-des-clauses"],
    ["İstanbul Sözleşme İncelemesi", "istanbul-sozlesme-incelemesi"],
    ["Analiza umów w Łodzi", "analiza-umow-w-lodzi"],
    ["  --Rules!!  ", "rules"],
    ["契約書", ""],
  ])("%s becomes %s", (name, command) => {
    expect(suggested(name)).toBe(command);
  });

  test("stays within the API's 49-character command limit", () => {
    const command = suggested(`${"word ".repeat(30)}end`);
    expect(command.length).toBeLessThanOrEqual(49);
    expect(command).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u);
  });
});
