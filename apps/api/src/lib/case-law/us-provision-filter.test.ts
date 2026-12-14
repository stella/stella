import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import { US_CODE_CONCURRENT_SECTIONS } from "@stll/legal-atlas/us-code-citations";
import { assertProperty } from "@stll/property-testing";

import {
  readUsProvisionFilter,
  type UsProvisionRefusalReason,
} from "./us-provision-filter";
import { usProvisionKeysOfTexts } from "./us-provision-keys";

type Provision = { title: number; section: string; path: readonly string[] };

const printed = ({ title, section, path }: Provision): string =>
  `${String(title)} U.S.C. § ${section}${path.map((label) => `(${label})`).join("")}`;

/** Sections whose numbers begin with one another, so a cut anywhere shows. */
const SECTIONS = [
  "2000",
  "2000e",
  "2000e-2",
  "2000e-20",
  "2000e-2a",
  "1983",
  "198",
];

const provision = fc.record({
  title: fc.constantFrom(4, 42),
  section: fc.constantFrom(...SECTIONS),
  path: fc.array(fc.constantFrom("a", "A", "1", "10", "i", "I", "b"), {
    maxLength: 4,
  }),
});

const cites = (cited: Provision, asked: Provision): boolean =>
  cited.title === asked.title &&
  cited.section === asked.section &&
  asked.path.length <= cited.path.length &&
  asked.path.every((label, index) => cited.path[index] === label);

describe("readUsProvisionFilter", () => {
  test("a filter matches the decisions citing its section and path, and no others", () => {
    assertProperty(
      "a filter matches the decisions citing its section and path, and no others",
      fc.property(
        fc.array(fc.array(provision, { minLength: 1, maxLength: 4 }), {
          minLength: 1,
          maxLength: 4,
        }),
        provision,
        fc.nat(),
        (decisions, other, seed) => {
          // Half the filters ask for a prefix of what some decision cites.
          const cited = decisions.flat();
          const source = cited[seed % cited.length] ?? other;
          for (const asked of [
            other,
            ...Array.from({ length: source.path.length + 1 }, (_, depth) => ({
              ...source,
              path: source.path.slice(0, depth),
            })),
          ]) {
            const read = readUsProvisionFilter(printed(asked));
            if (read.type === "refused") {
              return panic(`${printed(asked)}: ${read.reason}`);
            }
            expect(
              decisions.map((citations) =>
                usProvisionKeysOfTexts([
                  citations
                    .map((one) => `The claim arises under ${printed(one)}.`)
                    .join(" "),
                ]).keys.includes(read.key),
              ),
            ).toEqual(
              decisions.map((citations) =>
                citations.some((one) => cites(one, asked)),
              ),
            );
          }
        },
      ),
    );
  });

  test.each([
    ["42 U.S.C. § 2000e-2(a)(1)", "42 U.S.C. 2000e-2|s2000e-2/a/1"],
    ["17 U.S.C. 107", "17 U.S.C. 107|s107"],
    ["  42 U.S.C. § 2000e–2(a)(1)(A).  ", "42 U.S.C. 2000e-2|s2000e-2/a/1/A"],
    [
      "section 1915A(b)(1) of title 28, United States Code",
      "28 U.S.C. 1915a|s1915a/b/1",
    ],
  ])("%s asks for one key", (text, key) => {
    expect(readUsProvisionFilter(text)).toMatchObject({
      type: "resolved",
      key,
    });
  });

  test.each<[string, UsProvisionRefusalReason]>([
    ["§ 1983", "no_section"],
    ["civil rights", "no_section"],
    ["15 U.S.C. ch. 2", "no_section"],
    ["42 U.S.C. §§ 1981-1983", "range"],
    ["42 U.S.C. § 2000e-2(a)(1)-(2)", "range"],
    ["42 U.S.C. § 1983 et seq.", "range"],
    ["28 U.S.C. §§ 1331, 1332", "several_provisions"],
    ["42 U.S.C. § 1396a(a)(1), (2)", "several_provisions"],
    ["42 U.S.C. § 1983 and 1985", "several_provisions"],
    ["42 U.S.C. § 1983; 42 U.S.C. § 1983", "several_provisions"],
    ["42 U.S.C. § 2000e-2 (a)(1)", "unread_text"],
    ["28 U.S.C. § 1331 (2018)", "unread_text"],
    ["fair use under 17 U.S.C. § 107", "unread_text"],
    ["42 U.S.C. § 1983 note", "unread_text"],
    ["26 C.F.R. § 1.401(k)-1(a)", "regulation"],
  ])("%s is refused as %s", (text, reason) => {
    expect(readUsProvisionFilter(text)).toEqual({ type: "refused", reason });
  });

  test("a path longer than any key is refused, not cut", () => {
    expect(
      readUsProvisionFilter(`42 U.S.C. § 1983${"(a)".repeat(128)}`),
    ).toEqual({ type: "refused", reason: "too_deep" });
  });

  test.each([...US_CODE_CONCURRENT_SECTIONS])(
    "%s, printed twice under its number, is refused at any depth",
    (address) => {
      const [, title, section] =
        /^\/us\/usc\/t(\d+)\/s(.+)$/u.exec(address) ?? [];
      for (const path of ["", "(a)"]) {
        expect(
          readUsProvisionFilter(`${title} U.S.C. § ${section}${path}`),
        ).toEqual({ type: "refused", reason: "printed_twice" });
      }
    },
  );
});
