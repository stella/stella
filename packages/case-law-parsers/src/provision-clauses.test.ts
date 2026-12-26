import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { provisionClauses } from "./provision-clauses";

test("only semicolons and blank lines bound provision clauses", async () => {
  const part = fc
    .tuple(
      fc.constantFrom("dall'", "all'", "dell'", "dall’", ""),
      fc.constantFrom("art.", "Art.", "arts.", "artículo"),
      fc.constantFrom("24", "١٢٣", "𝟙𝟚", "A1"),
      fc.constantFrom(
        "c. e.",
        "párrs. I y II CE",
        "cod. Especial",
        "Cost. Italiana",
        "citta\u0300",
        "234",
      ),
      fc.constantFrom(".", "!", "?", "...", "\r\n"),
      fc.constantFrom("Ámbito", "E\u0301ste", "Ñandú", "Ècco", "LOTC", "II"),
    )
    .map(
      ([prefix, article, number, qualifier, punctuation, next]) =>
        `${prefix}${article} ${number} ${qualifier}${punctuation} ${next}`,
    );
  await assertProperty(
    "only semicolons and blank lines bound provision clauses",
    fc.property(
      fc.array(part, { minLength: 2, maxLength: 6 }),
      fc.constantFrom(";", ";;", "\n\n", "\r\n\r\n", "\r\n \r\n"),
      part,
      (leads, boundary, second) => {
        const first = leads.join(", ") + boundary;
        expect([...provisionClauses(first + second)]).toEqual([
          { start: 0, text: first },
          { start: first.length, text: second },
        ]);
      },
    ),
  );
});

test("clause text reconstructs the source with contiguous offsets", async () => {
  const delimiter = fc.constantFrom(";", ";;", "\r\n\r\n", "\n\n", "\r\n \r\n");
  await assertProperty(
    "clause text reconstructs the source with contiguous offsets",
    fc.property(
      fc.array(
        fc.oneof(
          delimiter,
          fc.string(),
          fc.constantFrom(
            "fin! È",
            "123. Ñ",
            "largo? Á",
            "a;;b",
            "citta\u0300. E\u0300",
            "٣٤! Ñ",
            "𝟙𝟚? Á",
          ),
        ),
        { maxLength: 30 },
      ),
      delimiter,
      (parts, separator) => {
        const source = parts.join("");
        const clauses = [...provisionClauses(source)];
        expect(clauses.map(({ text }) => text).join("")).toBe(source);
        let offset = 0;
        for (const { start, text } of clauses) {
          expect(start).toBe(offset);
          expect(text).toBe(source.slice(start, start + text.length));
          expect(text.length).toBeGreaterThan(0);
          offset += text.length;
        }
        expect(offset).toBe(source.length);
        expect([...provisionClauses(separator)]).toEqual([
          { start: 0, text: separator },
        ]);
      },
    ),
  );
});
