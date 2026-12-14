import { expect, test } from "bun:test";
import fc from "fast-check";

import {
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

/** The ceiling the corpus field census holds a title line to. */
const TITLE_LINE_CEILING = 1000;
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
    expect(facts.title).toHaveLength(records.length);
    for (const [index, title] of facts.title.entries()) {
      const record = records[index] ?? "";
      expect(title).not.toContain("#");
      expect(record.startsWith(title)).toBe(true);
      expect(codePoints(title)).toBeLessThanOrEqual(TITLE_LINE_CEILING);
    }
  }
});

const part = fc.oneof(
  fc.constantFrom(
    "Order of the Court of 6 October 2026.",
    " AB v Example Mission. ",
    "Appeal – Arbitration clause – Article 170b",
    "Υπόθεση C-999/99.",
    "Example Trading Ltd v OHIM & <MARK>",
    "",
    "  ",
  ),
  fc.string({ maxLength: 40 }).map((text) => text.replaceAll("#", "")),
);

/** A notice that states only its title record, so each run parses little. */
const MINIMAL_NOTICE =
  "<NOTICE><WORK/><EXPRESSION><EXPRESSION_TITLE><VALUE/></EXPRESSION_TITLE></EXPRESSION></NOTICE>";

test("any title record keeps every part and gives its first printed part as the label", () => {
  assertProperty(
    "notice title records split losslessly",
    fc.property(fc.array(part, { minLength: 1, maxLength: 6 }), (parts) => {
      const record = parts.join("#");
      const label = noticeTitleLabel(record);
      expect(label).not.toContain("#");
      const printed = parts
        .map((value) => value.trim())
        .find((value) => value.length > 0);
      expect(label).toBe(printed ?? record.trim());

      const $ = load(MINIMAL_NOTICE, { xml: true });
      $("NOTICE > EXPRESSION > EXPRESSION_TITLE > VALUE").text(record);
      const facts = parseEcjNotice($.xml());
      const stated = record.trim();
      expect(facts.noticeTitle).toEqual(stated.length > 0 ? [stated] : []);
      expect(facts.title).toEqual(
        stated.length > 0 ? [noticeTitleLabel(stated)] : [],
      );
    }),
  );
});
