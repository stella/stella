import { describe, expect, test } from "bun:test";

import type {
  DraftFinding,
  DraftVerification,
} from "@stll/api-contract/chat-draft-verification";

import { draftCheckNoteOf } from "./draft-check-note.logic";

const fixable = {
  kind: "date",
  fixability: "fixable",
  problem: "Datum uzavření neodpovídá podkladu.",
  sourceQuote: "dne 3. 3. 2026",
  draftQuote: "dne 3. 4. 2026",
} as const satisfies DraftFinding;

const needsUser = {
  kind: "other",
  fixability: "needs_user",
  problem: "Podklady neuvádějí rozhodné právo.",
  sourceQuote: "",
  draftQuote: "[[rozhodné právo]]",
} as const satisfies DraftFinding;

describe("a draft's check line on the phone", () => {
  test.each([
    [
      "failed",
      { status: "failed", reason: "timeout" },
      { tone: "warning", message: "failed" },
    ],
    [
      "revised",
      { status: "revised", findings: [fixable, needsUser] },
      { tone: "quiet", message: "revised" },
    ],
    [
      "needs_user",
      { status: "needs_user", findings: [needsUser, needsUser] },
      { tone: "quiet", message: "needsUser", count: 2 },
    ],
    ["passed", { status: "passed" }, { tone: "mark", message: "passed" }],
  ] as const satisfies readonly (readonly [
    string,
    DraftVerification,
    unknown,
  ])[])("%s shows its line", (_status, verification, note) => {
    expect(draftCheckNoteOf(verification)).toEqual(note);
  });

  test.each([
    ["a draft stored before the check", null],
    [
      "a draft the check did not apply to",
      { status: "not_applicable", reason: "round_used" },
    ],
  ] as const satisfies readonly (readonly [
    string,
    DraftVerification | null,
  ])[])("%s shows nothing", (_name, verification) => {
    expect(draftCheckNoteOf(verification)).toBeNull();
  });
});
