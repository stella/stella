/**
 * The EU provision path: its conventions, its anchors beside the ones EU
 * citations have always had, and its stored form beside national paths.
 */
import { panic, type Result } from "better-result";
import { describe, expect, test } from "bun:test";

import {
  euProvisionAnchor,
  parseEuProvisionAnchor,
} from "./eu-provision-citations";
import {
  checkEuSelection,
  euPathAnchor,
  type EuSelectionData,
  parseEuPathAnchor,
} from "./eu-provision-path";
import {
  decodeEuSelectionWire,
  decodeProvisionSelectionWire,
  encodeEuSelectionWire,
  encodeProvisionSelectionWire,
} from "./provision-path-schema";

const selection = (
  root: EuSelectionData["root"],
  label: string,
  children: EuSelectionData["children"] = [],
  sentence: string | null = null,
): EuSelectionData => ({ root, label, children, sentence, openEnded: false });

/** The value of a result a test expects to succeed. */
const valueOf = <T, E>(result: Result<T, E>): T =>
  result.isOk()
    ? result.value
    : panic(`expected a value: ${JSON.stringify(result.error)}`);

/** The error of a result a test expects to fail. */
const errorOf = <T, E>(result: Result<T, E>): E | "accepted" =>
  result.isErr() ? result.error : "accepted";

const anchorOf = (input: EuSelectionData) => valueOf(euPathAnchor(input));

describe("the conventions decided for every EU path", () => {
  test("a letter under a numbered point is a point nested in it", () => {
    // Regulation 1408/71, Article 14, point 1, letter (a).
    const path = selection("article", "14", [
      { level: "point", label: "1" },
      { level: "point", label: "a" },
    ]);
    expect(anchorOf(path)).toBe("art_14-num_1-pt_a");
    // Its parent's anchor is a prefix of it.
    expect(
      anchorOf(selection("article", "14", [{ level: "point", label: "1" }])),
    ).toBe("art_14-num_1");
    // The old parser reads it as nothing, never as paragraph 1, point a.
    expect(parseEuProvisionAnchor("art_14-num_1-pt_a")).toBeNull();
  });

  test("an article's suffix is part of its label", () => {
    expect(anchorOf(selection("article", "369za"))).toBe("art_369za");
    expect(parseEuPathAnchor("art_369za")).toEqual(
      selection("article", "369za"),
    );
    expect(parseEuProvisionAnchor("art_369za")).toBeNull();
  });

  test("an annex keeps the label it is printed with", () => {
    expect(anchorOf(selection("annex", "IV"))).toBe("anx_IV");
    expect(anchorOf(selection("annex", "IA"))).toBe("anx_IA");
    // `IV` is not turned into a number, and `iv` is another label.
    expect(anchorOf(selection("annex", "iv"))).toBe("anx_iv");
    expect(anchorOf(selection("annex", "4"))).toBe("anx_4");
  });

  test("an annex printed without a label is refused alike by every writer", () => {
    const anonymous = selection("annex", "");
    expect(euPathAnchor(anonymous).isErr()).toBe(true);
    expect(errorOf(checkEuSelection(anonymous))).toEqual({
      reason: "anonymous-annex",
    });
    expect(errorOf(encodeEuSelectionWire(anonymous))).toEqual({
      reason: "unencodable",
      problem: { reason: "anonymous-annex" },
    });
  });
});

describe("the closed table", () => {
  test.each([
    [
      "a recital holds no paragraph",
      selection("recital", "3", [{ level: "paragraph", label: "1" }]),
      "step",
    ],
    [
      "an article holds no table",
      selection("article", "3", [{ level: "table", label: "1" }]),
      "step",
    ],
    [
      "a section holds no part",
      selection("annex", "I", [
        { level: "section", label: "1" },
        { level: "part", label: "A" },
      ]),
      "step",
    ],
    [
      "a point is no paragraph's number",
      selection("article", "3", [{ level: "paragraph", label: "a" }]),
      "label",
    ],
    [
      "five points nested is more than any act prints",
      selection(
        "article",
        "3",
        ["1", "a", "i", "aa", "b"].map((label) => ({
          level: "point" as const,
          label,
        })),
      ),
      "nesting",
    ],
    ["a label with the anchor's separator", selection("annex", "I-A"), "label"],
  ])("%s", (_name, input, reason) => {
    const problem = errorOf(checkEuSelection(input));
    const read: string = problem === "accepted" ? problem : problem.reason;
    expect(read).toBe(reason);
    expect(encodeEuSelectionWire(input).isErr()).toBe(true);
    expect(euPathAnchor(input).isErr()).toBe(true);
  });
});

describe("anchors EU citations have always had", () => {
  test.each([
    {
      section: 5,
      sectionSuffix: null,
      subsection: null,
      letter: null,
      point: null,
    },
    {
      section: 5,
      sectionSuffix: "a",
      subsection: "1",
      letter: null,
      point: null,
    },
    {
      section: 5,
      sectionSuffix: null,
      subsection: "1",
      letter: "a",
      point: null,
    },
    {
      section: 5,
      sectionSuffix: null,
      subsection: "1",
      letter: "a",
      point: "2",
    },
    {
      section: 5,
      sectionSuffix: null,
      subsection: null,
      letter: null,
      point: "2",
    },
  ])("print unchanged: %o", (parts) => {
    const reference = {
      ...parts,
      unit: "article" as const,
      sentence: null,
      openEnded: false,
    };
    const anchor = euProvisionAnchor(reference);
    const path = parseEuPathAnchor(anchor);
    expect(path).not.toBeNull();
    expect(path === null ? null : anchorOf(path)).toBe(anchor);
  });
});

describe("the stored form", () => {
  const path = selection(
    "annex",
    "II",
    [
      { level: "part", label: "A" },
      { level: "point", label: "3" },
    ],
    "2",
  );

  test("reads back to the same bytes", () => {
    const stored = valueOf(encodeEuSelectionWire(path));
    expect(stored).toBe(
      '{"version":1,"kind":"eu-path","selection":{"root":"annex","label":"II","children":[{"level":"part","label":"A"},{"level":"point","label":"3"}],"sentence":"2","openEnded":false}}',
    );
    expect(valueOf(decodeEuSelectionWire(stored))).toEqual(path);
  });

  test("is an unknown variant to the national reader, and the national form to it", () => {
    const stored = valueOf(encodeEuSelectionWire(path));
    expect(errorOf(decodeProvisionSelectionWire(stored))).toEqual({
      reason: "unknown-variant",
      version: 1,
      kind: "eu-path",
    });
    const national = valueOf(
      encodeProvisionSelectionWire({
        unit: "section",
        section: 5,
        sectionSuffix: null,
        subsection: null,
        letter: null,
        point: null,
        sentence: null,
        openEnded: false,
      }),
    );
    expect(errorOf(decodeEuSelectionWire(national))).toEqual({
      reason: "unknown-variant",
      version: 1,
      kind: "section-path",
    });
  });

  test("refuses bytes that are not its canonical encoding", () => {
    const stored = valueOf(encodeEuSelectionWire(path));
    const reordered = stored.replace(
      '"sentence":"2","openEnded":false',
      '"openEnded":false,"sentence":"2"',
    );
    expect(errorOf(decodeEuSelectionWire(reordered))).toEqual({
      reason: "malformed",
      problem: { reason: "not-canonical-bytes" },
    });
  });
});
