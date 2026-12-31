import { expect, test } from "bun:test";
import * as fc from "fast-check";

import {
  NOTICE_TITLE_LABEL_MAX_CODE_POINTS,
  noticeTitleLabel,
  parseEcjNotice,
} from "@stll/case-law-parsers/eu-ecj-notice";
import { load } from "@stll/html";
import { assertProperty } from "@stll/property-testing";

const FIXTURES = [
  "eu-ecj-notice-en.xml.gz",
  "eu-ecj-notice-el.xml.gz",
  "eu-ecj-notice-62026CO0122-cs.xml.gz",
  "eu-ecj-62003TJ0033.en.notice.xml.gz",
] as const;

const readNotice = async (name: string): Promise<string> =>
  new TextDecoder().decode(
    Bun.gunzipSync(
      await Bun.file(new URL(`__fixtures__/${name}`, import.meta.url)).bytes(),
    ),
  );

const notices = await Promise.all(FIXTURES.map(readNotice));

/** The `<VALUE>` texts of the expression's own element with this tag. */
const statedValues = (xml: string, tag: string): string[] => {
  const $ = load(xml, { xml: true });
  return $(`NOTICE > EXPRESSION > ${tag} > VALUE`)
    .toArray()
    .map((element) => $(element).text().trim())
    .filter((value) => value.length > 0);
};

const codePoints = (text: string): number => Array.from(text).length;

test("a notice keeps the Office's title record and parties and files only the label line as title", () => {
  for (const notice of notices) {
    const facts = parseEcjNotice(notice);
    const records = statedValues(notice, "EXPRESSION_TITLE");
    expect(records.length).toBeGreaterThan(0);
    expect(facts.noticeTitle).toEqual(records);
    expect(facts.parties).toEqual(
      statedValues(notice, "EXPRESSION_CASE-LAW_PARTIES"),
    );
    // Every committed record prints its label before the first `#`.
    expect(facts.title).toHaveLength(records.length);
    for (const [index, title] of facts.title.entries()) {
      const record = records[index] ?? "";
      expect(title).not.toContain("#");
      expect(record.startsWith(title)).toBe(true);
      expect(codePoints(title)).toBeLessThanOrEqual(
        NOTICE_TITLE_LABEL_MAX_CODE_POINTS,
      );
    }
  }
});

/** Text with no `#`, as one part of a record. */
const part = fc.oneof(
  fc.constantFrom(
    "",
    "  ",
    " AB v Example Mission. ",
    "Appeal – Arbitration clause – Article 170b",
    "Example Trading Ltd v OHIM & <MARK>",
  ),
  fc.string({ maxLength: 40 }).map((text) => text.replaceAll("#", "")),
);

/** A label slot: empty, printed, or straddling the label bound. */
const labelSlot = fc.oneof(
  part,
  fc.constantFrom("Order of the Court of 6 October 2026.", "Υπόθεση C-999/99."),
  fc
    .array(fc.constantFrom("a", "é", "Ω", "😀", " "), {
      minLength: NOTICE_TITLE_LABEL_MAX_CODE_POINTS - 10,
      maxLength: NOTICE_TITLE_LABEL_MAX_CODE_POINTS + 10,
    })
    .map((characters) => characters.join("")),
);

/** A notice that states only its title record, so each run parses little. */
const MINIMAL_NOTICE =
  "<NOTICE><WORK/><EXPRESSION><EXPRESSION_TITLE><VALUE/></EXPRESSION_TITLE></EXPRESSION></NOTICE>";

const parseRecord = (record: string) => {
  const $ = load(MINIMAL_NOTICE, { xml: true });
  $("NOTICE > EXPRESSION > EXPRESSION_TITLE > VALUE").text(record);
  return parseEcjNotice($.xml());
};

/** What a record built from this slot and these parts files as its title. */
const expectedLabel = (slot: string): string | undefined => {
  const label = slot.trim();
  return label.length > 0 &&
    codePoints(label) <= NOTICE_TITLE_LABEL_MAX_CODE_POINTS
    ? label
    : undefined;
};

test("a title is its printed label slot or absent, never a delimiter, the parties or an unbounded record", async () => {
  // The shapes the review named: delimiters only, an empty label slot
  // before the parties, and a record with no delimiter at all.
  for (const [record, label] of [
    ["#", undefined],
    ["##", undefined],
    [" # # ", undefined],
    ["#AB v Example Mission.#Case C-999/99.", undefined],
    ["a".repeat(NOTICE_TITLE_LABEL_MAX_CODE_POINTS + 1), undefined],
    [
      "Order of the Court of 6 October 2026.",
      "Order of the Court of 6 October 2026.",
    ],
  ] as const) {
    expect(noticeTitleLabel(record)).toBe(label);
  }
  await assertProperty(
    "a title is its printed label slot or absent, never a delimiter, the parties or an unbounded record",
    fc.property(labelSlot, fc.array(part, { maxLength: 5 }), (slot, rest) => {
      const record = [slot, ...rest].join("#");
      const label = expectedLabel(slot);
      expect(noticeTitleLabel(record)).toBe(label);

      const facts = parseRecord(record);
      const stated = record.trim();
      expect(facts.noticeTitle).toEqual(stated.length > 0 ? [stated] : []);
      expect(facts.title).toEqual(
        label === undefined || stated.length === 0 ? [] : [label],
      );
      for (const title of facts.title) {
        expect(title).not.toBe("");
        expect(title).not.toContain("#");
        expect(codePoints(title)).toBeLessThanOrEqual(
          NOTICE_TITLE_LABEL_MAX_CODE_POINTS,
        );
      }
    }),
  );
});
