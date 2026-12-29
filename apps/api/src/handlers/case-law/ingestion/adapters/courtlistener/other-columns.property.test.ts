import { panic, Result } from "better-result";
import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { SOURCE_RAW_ENVELOPE_CONTENT_TYPE } from "@stll/case-law-ingestion-core/ingestion-types";
import { COURTLISTENER_TEXT_FORMATS } from "@stll/case-law-parsers/courtlistener/select";
import { guardParser } from "@stll/case-law-parsers/parser-reader-guard";
import { assertProperty } from "@stll/property-testing";

import {
  type mapCourtListenerRecord as MapCourtListenerRecord,
  mapCourtListenerRecord as uncheckedMapCourtListenerRecord,
  mapCourtListenerWithReport,
} from "./map";
import { decodeCourtListenerRaw } from "./raw";
import { admitCourtListenerRecord } from "./record";
import { courtListenerRecord, opinionRow } from "./test-records";

const mapCourtListenerRecord: typeof MapCourtListenerRecord = guardParser(
  uncheckedMapCourtListenerRecord,
);

const SHARED =
  "The reviewing court holds that the motion was timely and the order stands on the stated grounds.";

const word = fc.constantFrom(
  "notice",
  "affirmed",
  "§ 12",
  "Řád",
  "𝔄",
  "&amp;",
  "costs",
  "remanded",
  "“as amended”",
);
const passage = fc
  .array(word, { minLength: 4, maxLength: 12 })
  .map((words) => `Further the court states ${words.join(" ")}.`);

const columnText = (
  format: (typeof COURTLISTENER_TEXT_FORMATS)[number],
  passages: readonly string[],
): string => {
  const paragraphs = [SHARED.repeat(5), ...passages];
  if (format === "plain_text") {
    return paragraphs.join("\n\n").replaceAll("&amp;", "&");
  }
  const body = paragraphs.map((text) => `<p>${text}</p>`).join("");
  return format === "xml_harvard" ? `<opinion>${body}</opinion>` : body;
};

/** One opinion row whose columns hold different passages. */
const columns = fc
  .record(
    Object.fromEntries(
      COURTLISTENER_TEXT_FORMATS.map((format) => [
        format,
        fc.array(passage, { maxLength: 3 }),
      ]),
    ),
    { requiredKeys: [] },
  )
  .map((held) =>
    COURTLISTENER_TEXT_FORMATS.flatMap((format) => {
      const passages = held[format];
      return passages === undefined
        ? []
        : [[format, columnText(format, passages)] as const];
    }),
  )
  .filter((held) => held.length > 1);

test("every column a decision reports is read back whole from its stored raw", async () => {
  let reported = 0;
  await assertProperty(
    "every column a decision reports is read back whole from its stored raw",
    fc.property(columns, (held) => {
      const row = opinionRow({
        id: "31",
        xml_harvard: "",
        ...Object.fromEntries(held),
      });
      const input = courtListenerRecord({ opinions: [row] });
      let otherColumns: readonly { format: string; status: string }[] = [];
      const decision = mapCourtListenerWithReport(input, (outcome) => {
        otherColumns = outcome.opinions.flatMap((each) => each.otherColumns);
      }).unwrap();
      expect(mapCourtListenerRecord(input).unwrap().sourceRaw).toBe(
        decision.sourceRaw,
      );
      expect(decision.metadata["textSelection"]).toMatchObject([
        { opinionId: "31", otherColumns },
      ]);
      // As the object store returns it: bytes, then the stored envelope.
      const stored = new TextDecoder("utf-8", { fatal: true }).decode(
        new TextEncoder().encode(
          decision.sourceRaw ?? panic("The decision keeps no raw record"),
        ),
      );
      const decoded = decodeCourtListenerRaw({
        raw: stored,
        contentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
      });
      if (Result.isError(decoded)) {
        return panic("The stored raw record does not decode");
      }
      const opinion =
        admitCourtListenerRecord(decoded.value).unwrap().opinions.at(0) ??
        panic("The stored raw record has no opinion");
      for (const [format, text] of held) {
        expect(opinion.row[format]).toBe(text);
      }
      reported += otherColumns.length;
      return undefined;
    }),
  );
  expect(reported).toBeGreaterThan(0);
});
