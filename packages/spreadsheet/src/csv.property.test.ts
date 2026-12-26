import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { CSV_PARSE_STATUS, escapeCSV, parseCSV } from "./csv.ts";

/**
 * Minimal RFC 4180 single-field reader: given the text of one CSV cell as
 * `escapeCSV` would emit it, recover the logical value a conformant parser
 * (Excel, Numbers, LibreOffice, csv-parse) would read back. Deliberately
 * independent of `escapeCSV` so the roundtrip below tests the *contract*.
 */
const readCsvField = (cell: string): string => {
  if (!cell.startsWith('"')) {
    return cell;
  }
  let out = "";
  let i = 1;
  while (i < cell.length) {
    const ch = cell[i];
    if (ch === '"') {
      if (cell[i + 1] === '"') {
        out += '"';
        i += 2;
        continue;
      }
      return out;
    }
    out += ch;
    i += 1;
  }
  return out;
};

const FORMULA_PREFIX_RE = /^\s*[=+\-@\t\r\n]/u;
const LIVE_FORMULA_RE = /^[=+\-@]/u;

// Bias the input toward the structural characters that drive escaping
// (delimiters, quotes, newlines, formula sigils, leading whitespace) while
// still covering plain text and non-ASCII.
const csvText = fc.oneof(
  fc.string(),
  fc
    .array(
      fc.constantFrom(
        "a",
        "Z",
        "9",
        " ",
        ",",
        '"',
        "\n",
        "\r",
        "\t",
        "=",
        "+",
        "-",
        "@",
        "|",
        "š",
        "字",
        "=SUM(",
        "()",
      ),
      { maxLength: 8 },
    )
    .map((parts) => parts.join("")),
);

describe("escapeCSV (properties)", () => {
  test("a flagged formula value always gets the tab guard", async () => {
    await assertProperty(
      "a flagged formula value always gets the tab guard",
      fc.property(csvText, (value) => {
        if (FORMULA_PREFIX_RE.test(value)) {
          expect(escapeCSV(value).startsWith('"\t')).toBe(true);
        }
      }),
      { numRuns: 1000 },
    );
  });

  test("roundtrips through an RFC-4180 reader without data loss", async () => {
    await assertProperty(
      "roundtrips through an RFC-4180 reader without data loss",
      fc.property(csvText, (value) => {
        // Formula values intentionally gain a leading tab (the neutralizer);
        // every other character must survive verbatim.
        const expected = FORMULA_PREFIX_RE.test(value) ? `\t${value}` : value;
        expect(readCsvField(escapeCSV(value))).toBe(expected);
      }),
      { numRuns: 1000 },
    );
  });

  test("roundtrips exported cells through the import parser", async () => {
    await assertProperty(
      "roundtrips exported cells through the import parser",
      fc.property(
        csvText.filter((value) => value.length > 0),
        (value) => {
          expect(parseCSV(escapeCSV(value))).toEqual({
            status: CSV_PARSE_STATUS.SUCCESS,
            rows: [[value]],
          });
        },
      ),
      { numRuns: 1000 },
    );
  });

  test("the decoded cell never begins with a live formula character", async () => {
    await assertProperty(
      "the decoded cell never begins with a live formula character",
      fc.property(csvText, (value) => {
        expect(LIVE_FORMULA_RE.test(readCsvField(escapeCSV(value)))).toBe(
          false,
        );
      }),
      { numRuns: 1000 },
    );
  });
});
