import { describe, expect, test } from "bun:test";

import {
  dismissalKey,
  hasUnsavedEdits,
  isFixDiff,
  isFixManySaved,
  isFixRequest,
  isFixSaved,
  pairKey,
} from "../src/dictation/dictation-fix";
import { isLearnedView, listedFixes } from "../src/mainview/dictation-learned";

describe("fix panel", () => {
  test("pairKey distinguishes pairs by both sides", () => {
    expect(pairKey({ from: "čus", to: "čau" })).not.toBe(
      pairKey({ from: "čus", to: "ahoj" }),
    );
    expect(pairKey({ from: "čus", to: "čau" })).toBe(
      pairKey({ from: "čus", to: "čau" }),
    );
  });

  test("dismissalKey matches initial-capital equivalents and keeps conflicts distinct", () => {
    expect(dismissalKey({ from: "Čus", to: "Čau" })).toBe(
      dismissalKey({ from: "čus", to: "čau" }),
    );
    expect(dismissalKey({ from: "Pane doktore", to: "Paní doktorko" })).toBe(
      dismissalKey({ from: "pane doktore", to: "paní doktorko" }),
    );
    expect(dismissalKey({ from: "Pane Nováku", to: "Paní Nováková" })).toBe(
      dismissalKey({ from: "pane Nováku", to: "paní Nováková" }),
    );
    expect(dismissalKey({ from: "ǅak", to: "ǅep" })).toBe(
      dismissalKey({ from: "ǆak", to: "ǆep" }),
    );
    // True conflicts, different targets, one-sided capitals, and special letters stay distinct.
    expect(dismissalKey({ from: "novák", to: "Novák" })).not.toBe(
      dismissalKey({ from: "novák", to: "NOVÁK" }),
    );
    expect(dismissalKey({ from: "Čus", to: "Čau" })).not.toBe(
      dismissalKey({ from: "čus", to: "nazdar" }),
    );
    expect(dismissalKey({ from: "Čus", to: "Čau" })).not.toBe(
      dismissalKey({ from: "čus", to: "Čau" }),
    );
    expect(dismissalKey({ from: "čus", to: "Čau" })).not.toBe(
      dismissalKey({ from: "čus", to: "čau" }),
    );
    expect(dismissalKey({ from: "İstanbul", to: "İzmir" })).not.toBe(
      dismissalKey({ from: "istanbul", to: "izmir" }),
    );
    expect(dismissalKey({ from: "SSa", to: "SSb" })).not.toBe(
      dismissalKey({ from: "ßa", to: "ßb" }),
    );
  });

  test("only the shapes the native side sends are read", () => {
    expect(
      isFixRequest({
        lastText: "Ahoj čus.",
        lastTextTruncated: false,
        selection: null,
      }),
    ).toBe(true);
    expect(
      isFixRequest({
        lastText: null,
        lastTextTruncated: false,
        selection: "Najem",
      }),
    ).toBe(true);
    expect(
      isFixRequest({
        lastText: 123,
        lastTextTruncated: false,
        selection: null,
      }),
    ).toBe(false);
    expect(
      isFixDiff({
        pairs: [{ from: "čus", to: "čau" }],
        tooLarge: false,
        tooLongRun: false,
        unrememberable: false,
      }),
    ).toBe(true);
    expect(
      isFixDiff({
        pairs: [{ from: "čus", to: "čau" }],
        tooLarge: false,
        tooLongRun: false,
      }),
    ).toBe(false);
    expect(
      isFixDiff({
        pairs: [{ from: "čus" }],
        tooLarge: false,
        tooLongRun: false,
        unrememberable: false,
      }),
    ).toBe(false);
    expect(isFixSaved({ status: "saved" })).toBe(true);
    expect(isFixSaved({ reason: "tooManyWords", status: "refused" })).toBe(
      true,
    );
    expect(isFixSaved({ reason: "conflict", status: "refused" })).toBe(true);
    expect(isFixSaved({ reason: "tooManyFixes", status: "refused" })).toBe(
      true,
    );
    expect(isFixSaved({ reason: "other", status: "refused" })).toBe(false);
    expect(isFixSaved({ status: "notSaved" })).toBe(true);
    expect(isFixSaved(null)).toBe(false);
    expect(isFixManySaved({ status: "saved" })).toBe(true);
    expect(
      isFixManySaved({ index: 1, reason: "conflict", status: "refused" }),
    ).toBe(true);
    expect(
      isFixManySaved({ index: -1, reason: "same", status: "refused" }),
    ).toBe(false);
    expect(isFixManySaved({ status: "notSaved" })).toBe(true);
  });

  test("hasUnsavedEdits detects edits in lastDictation, selection, and empty modes", () => {
    expect(
      hasUnsavedEdits({
        edited: "",
        from: "",
        mode: "loading",
        original: null,
        selection: null,
        to: "",
      }),
    ).toBe(false);
    expect(
      hasUnsavedEdits({
        edited: "Ahoj čus.",
        from: "",
        mode: "lastDictation",
        original: "Ahoj čus.",
        selection: null,
        to: "",
      }),
    ).toBe(false);
    expect(
      hasUnsavedEdits({
        edited: "Ahoj čau.",
        from: "",
        mode: "lastDictation",
        original: "Ahoj čus.",
        selection: null,
        to: "",
      }),
    ).toBe(true);
    expect(
      hasUnsavedEdits({
        edited: "",
        from: "čus",
        mode: "selection",
        original: null,
        selection: "čus",
        to: "čus",
      }),
    ).toBe(false);
    expect(
      hasUnsavedEdits({
        edited: "",
        from: "čus",
        mode: "selection",
        original: null,
        selection: "čus",
        to: "čau",
      }),
    ).toBe(true);
    expect(
      hasUnsavedEdits({
        edited: "",
        from: "",
        mode: "nothing",
        original: null,
        selection: null,
        to: "",
      }),
    ).toBe(false);
    expect(
      hasUnsavedEdits({
        edited: "",
        from: "čus",
        mode: "nothing",
        original: null,
        selection: null,
        to: "",
      }),
    ).toBe(true);
    expect(
      hasUnsavedEdits({
        edited: "",
        from: "",
        mode: "nothing",
        original: null,
        selection: null,
        to: "čau",
      }),
    ).toBe(true);
  });
});

describe("learned fixes", () => {
  const fix = (status: string) => ({
    from: "najem",
    seen: 2,
    status,
    to: "Nájem",
  });

  test("Settings lists fixes that are on or switched off", () => {
    const view = {
      fixes: [fix("learning"), fix("on"), fix("off"), fix("contradicted")],
    };
    expect(isLearnedView(view)).toBe(true);
    if (isLearnedView(view)) {
      expect(listedFixes(view.fixes).map(({ status }) => status)).toEqual([
        "on",
        "off",
      ]);
    }
  });

  test("an unknown status is not read", () => {
    expect(isLearnedView({ fixes: [fix("maybe")] })).toBe(false);
    expect(isLearnedView({})).toBe(false);
  });
});
