import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { encodeHTML } from "entities";
import * as fc from "fast-check";

import {
  decodeSourceRawEnvelope,
  STORED_RAW_REPARSE_REJECTION,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { entityResidueIn } from "@stll/case-law-parsers/entity-residue";
import { assertProperty } from "@stll/property-testing";

import {
  assembleSkCourtsDecision,
  skCourtsAdapter,
  skCourtsListingIdentity,
} from "@/api/handlers/case-law/ingestion/adapters/sk-courts";
import {
  capturedSkDocumentReplayInput,
  replayCapturedSkDocument as replay,
} from "@/api/tests/helpers/sk-document-raw-storage";

const fixture = () =>
  ({
    item: {
      guid: "source&amp;key",
      spisovaZnacka: "7C&#x2F;221/1991",
      sud: {
        registreGuid: "sud_102",
        nazov: "Okresn&#253; s&#250;d Bratislava I",
      },
      sudca: { meno: "JUDr. M&#225;rie &#x160;imekovej" },
      formaRozhodnutia: "Uznesenie&nbsp;o trov&#225;ch",
      povaha: ["Ob&#269;ianskopr&#225;vne", "A &amp; B"],
    },
    detail: {
      oblast: ["Ob&#269;ianske pr&#225;vo"],
      podOblast: ["N&#225;hrada &#x161;kody"],
      odkazovanePredpisy: [
        {
          nazov: "Z&#225;kon &amp; predpis",
          url: "https://example.org/?a=1&amp;b=2",
        },
      ],
      dokument: { name: "Rozsudok_&#381;ilina.pdf" },
      povodnySud: { nazov: "Okresn&#253; s&#250;d &#381;ilina" },
      povodnaSpisovaZnacka: "1C&#47;2/2024",
    },
    courtRegistry: {
      status: "available",
      record: {
        registreGuid: "sud_102",
        nazov: "Okresn&#253; s&#250;d Bratislava I",
        typSudu: "Okresn&#253; s&#250;d",
        skratka_string: "OS&nbsp;BA I",
      },
    },
  }) satisfies Parameters<typeof assembleSkCourtsDecision>[0];

const codePointOf = (character: string): number =>
  character.codePointAt(0) ?? panic("a spread character has a code point");

const decisionFor = (judge: string) =>
  assembleSkCourtsDecision({
    item: {
      guid: "fixture",
      spisovaZnacka: "1C/2/2024",
      sud: { nazov: "Okresný súd Žilina" },
      sudca: { meno: judge },
    },
    detail: null,
  }) ?? panic("entity fixture is unkeyable");

// Judicial Unicode text in its stored spacing, without literal entity or markup
// syntax or HTML-invalid scalars.
const judicialText = fc
  .array(
    fc
      .integer({ min: 0x20, max: 0x10_ff_ff })
      .filter(
        (codePoint) =>
          codePoint !== 0x26 &&
          codePoint !== 0x3c &&
          !(codePoint >= 0x7f && codePoint < 0xa0) &&
          !(codePoint >= 0xd8_00 && codePoint <= 0xdf_ff),
      ),
    { maxLength: 100 },
  )
  .map((codePoints) =>
    String.fromCodePoint(...codePoints)
      .replace(/ +/gu, " ")
      .trim(),
  );

describe("Slovak court display text decodes publisher entities to stable text", () => {
  test("decodes named, decimal and hexadecimal references across display fields", () => {
    const parts = fixture();
    const decision =
      assembleSkCourtsDecision(parts) ?? panic("fixture is unkeyable");
    expect(decision).toMatchObject({
      caseNumber: "7C/221/1991",
      court: "Okresný súd Bratislava I",
      decisionType: "Uznesenie\u00a0o trovách",
      sourceDocumentId: "source&amp;key",
      metadata: {
        judge: "JUDr. Márie Šimekovej",
        decisionNature: ["Občianskoprávne", "A & B"],
        area: ["Občianske právo"],
        subArea: ["Náhrada škody"],
        documentName: "Rozsudok_Žilina.pdf",
        originCourt: "Okresný súd Žilina",
        originCaseNumber: "1C/2/2024",
        referencedLegislation: [
          { nazov: "Zákon & predpis", url: "https://example.org/?a=1&amp;b=2" },
        ],
        courtRegistry: {
          nazov: "Okresný súd Bratislava I",
          typSudu: "Okresný súd",
          skratka_string: "OS\u00a0BA I",
        },
      },
    });
    expect(skCourtsListingIdentity(parts.item)).toEqual({
      type: "document",
      sourceDocumentId: "source&amp;key",
    });
    expect(skCourtsListingIdentity({ ...parts.item, guid: null })).toEqual({
      type: "case-number",
      caseNumber: decision.caseNumber,
      language: "sk",
    });
    const raw = decodeSourceRawEnvelope(decision.sourceRaw ?? "");
    expect(raw?.["listing"]).toBe(JSON.stringify(parts.item));
    expect(raw?.["detail"]).toBe(JSON.stringify(parts.detail));
    expect(raw?.["court-registry"]).toBe(
      JSON.stringify(parts.courtRegistry.record),
    );
  });

  test.each(["spisovaZnacka", "court"] as const)(
    "a markup-only required %s keeps its publisher identity and raw in quarantine",
    (field) => {
      const parts = fixture();
      const item = {
        ...parts.item,
        spisovaZnacka:
          field === "spisovaZnacka" ? "<p></p>" : parts.item.spisovaZnacka,
        sud: {
          ...parts.item.sud,
          nazov: field === "court" ? "&lt;br/&gt;" : parts.item.sud.nazov,
        },
      };
      const decision = assembleSkCourtsDecision({ ...parts, item });
      expect(decision).not.toBeNull();
      if (decision === null) {
        panic("stated labels must reach quarantine");
      }
      expect(decision.plainTextOutcome.type).toBe("item_build_failed");
      expect(decision.sourceDocumentId).toBe(item.guid);
      expect(decision.isListingOnly).toBe(true);
      expect(
        decodeSourceRawEnvelope(decision.sourceRaw ?? "")?.["listing"],
      ).toBe(JSON.stringify(item));
      expect(skCourtsListingIdentity(item)).toEqual({
        type: "document",
        sourceDocumentId: item.guid,
      });
    },
  );

  test("a rejected docket without a publisher id is not a lookup for an unstored raw docket", () => {
    const parts = fixture();
    const item = {
      ...parts.item,
      guid: null,
      spisovaZnacka: "{\\rtf1 rejected}",
    };
    const decision =
      assembleSkCourtsDecision({ ...parts, item }) ??
      panic("stated labels must reach quarantine");
    expect(decision.plainTextOutcome.type).toBe("item_build_failed");
    expect(decision.caseNumber.toString()).not.toBe(item.spisovaZnacka);
    expect(skCourtsListingIdentity(item)).toEqual({ type: "unidentifiable" });
  });

  test("stored raw replay preserves the same decoded fields", async () => {
    const original =
      assembleSkCourtsDecision(fixture()) ?? panic("fixture is unkeyable");
    const input = {
      raw: new TextEncoder().encode(
        original.sourceRaw ?? panic("fixture stores no raw"),
      ),
      contentType: original.sourceRawContentType ?? "",
      caseNumber: original.caseNumber,
      sourceDocumentId: original.sourceDocumentId ?? null,
      language: "sk",
      court: original.court,
      ecli: null,
      decisionDate: null,
      decisionType: null,
      sourceUrl: null,
      documentUrl: null,
      metadata: {},
    };
    const captured = await capturedSkDocumentReplayInput(input);
    const replayStored =
      skCourtsAdapter.reparseStoredRaw ?? panic("SK courts replay required");
    const first = await replayStored(captured);
    const second = await replayStored(captured);
    expect(first).toEqual(
      expect.objectContaining({
        type: "parsed",
        result: expect.objectContaining({
          ...original,
          fulltext: expect.stringContaining("Stored decision text."),
          documentAst: expect.objectContaining({
            blocks: expect.arrayContaining([
              expect.objectContaining({ plainText: "Stored decision text." }),
            ]),
          }),
          sections: expect.arrayContaining([
            expect.objectContaining({
              text: expect.stringContaining("Stored decision text."),
            }),
          ]),
          sourceRaw: new TextDecoder().decode(captured.raw),
        }),
      }),
    );
    expect(second).toEqual(first);
    if (first.type !== "parsed") {
      panic("Captured decision must replay");
    }
    expect(decodeSourceRawEnvelope(first.result.sourceRaw ?? "")).toEqual(
      decodeSourceRawEnvelope(original.sourceRaw ?? ""),
    );
  });

  describe("a row stored before decoding replays under its encoded docket", () => {
    const storedRowFor = ({
      listedDocket,
      storedDocket,
      guid = "sk-guid-1",
    }: {
      listedDocket: string;
      storedDocket: string;
      guid?: string | null;
    }) => {
      const parts = fixture();
      const assembled =
        assembleSkCourtsDecision({
          ...parts,
          item: { ...parts.item, guid, spisovaZnacka: listedDocket },
        }) ?? panic("fixture is unkeyable");
      return {
        raw: new TextEncoder().encode(
          assembled.sourceRaw ?? panic("fixture stores no raw"),
        ),
        contentType: assembled.sourceRawContentType ?? "",
        caseNumber: storedDocket,
        sourceDocumentId: assembled.sourceDocumentId ?? null,
        language: "sk",
        court: assembled.court,
        ecli: null,
        decisionDate: null,
        decisionType: null,
        sourceUrl: null,
        documentUrl: null,
        metadata: {},
      };
    };

    test("the encoded docket a pre-decoding parser stored is the decoded one", async () => {
      const outcome = await replay(
        storedRowFor({
          listedDocket: "7C&#x2F;221/1991",
          storedDocket: "7C&#x2F;221/1991",
        }),
      );
      expect(outcome).toMatchObject({
        type: "parsed",
        result: { caseNumber: "7C/221/1991", sourceDocumentId: "sk-guid-1" },
        legacyCaseNumber: "7C&#x2F;221/1991",
      });
    });

    test("a docket stored as decoded needs no legacy match", async () => {
      const outcome = await replay(
        storedRowFor({
          listedDocket: "7C&#x2F;221/1991",
          storedDocket: "7C/221/1991",
        }),
      );
      expect(outcome).toMatchObject({ type: "parsed" });
      expect(outcome).not.toHaveProperty("legacyCaseNumber");
    });

    test("a genuinely different docket is still another decision", async () => {
      for (const storedDocket of [
        "7C&#x2F;222/1991",
        "7C/222/1991",
        "7c/221/1991",
      ]) {
        expect(
          await replay(
            storedRowFor({ listedDocket: "7C&#x2F;221/1991", storedDocket }),
          ),
        ).toMatchObject({
          type: "rejected",
          rejection: STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH,
        });
      }
    });

    test("every encoding layer of a docket reaches the same stored form on both sides", async () => {
      // Both sides go through the one canonical form, however many times the
      // publisher or an earlier parser encoded the docket.
      for (const { listedDocket, storedDocket } of [
        {
          listedDocket: "7C&amp;#x2F;221/1991",
          storedDocket: "7C&amp;#x2F;221/1991",
        },
        {
          listedDocket: "7C&#x2F;221/1991",
          storedDocket: "7C&amp;#x2F;221/1991",
        },
        // The canonical form trims, so surrounding whitespace is no difference.
        {
          listedDocket: "7C&#x2F;221/1991",
          storedDocket: "7C&#x2f;221/1991 ",
        },
      ]) {
        expect(
          await replay(storedRowFor({ listedDocket, storedDocket })),
        ).toMatchObject({
          type: "parsed",
          result: { caseNumber: "7C/221/1991", sourceDocumentId: "sk-guid-1" },
          legacyCaseNumber: storedDocket,
        });
      }
    });

    test("a row keyed by its docket is not migrated to a new spelling", async () => {
      expect(
        await replay(
          storedRowFor({
            listedDocket: "7C&#x2F;221/1991",
            storedDocket: "7C&#x2F;221/1991",
            guid: null,
          }),
        ),
      ).toMatchObject({
        type: "rejected",
        rejection: STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH,
      });
    });
  });

  test("preserves literal ampersands, unknown entities, and unfinished references", () => {
    const text = "Novák & synovia; &neexistuje; &#x; &#; &amp bez bodkočiarky";
    expect(decisionFor(text).metadata["judge"] === text).toBe(true);
    expect(decisionFor(encodeHTML(text)).metadata["judge"] === text).toBe(true);
  });

  test("double encoding decodes until no entity is left", () => {
    for (const { source, expected } of [
      { source: "A &amp;amp; B", expected: "A & B" },
      { source: "&amp;#253;", expected: "ý" },
      { source: "&amp;#xFD;", expected: "ý" },
      { source: "A&amp;nbsp;B", expected: "A\u00a0B" },
    ]) {
      expect(decisionFor(source).metadata["judge"] === expected).toBe(true);
    }
  });

  test("absent text remains absent", () => {
    const decision = assembleSkCourtsDecision({
      item: {
        spisovaZnacka: "1C/2/2024",
        sud: { nazov: "Okresný súd Žilina" },
        povaha: null,
      },
      detail: { oblast: null, podOblast: null, odkazovanePredpisy: null },
    });
    expect(decision?.metadata).toMatchObject({
      judge: undefined,
      area: null,
      subArea: null,
      decisionNature: null,
      referencedLegislation: null,
    });
    expect(assembleSkCourtsDecision({ item: {}, detail: null })).toBeNull();
    // A registry that states a name as null keeps saying so.
    const registered = assembleSkCourtsDecision({
      item: {
        spisovaZnacka: "1C/2/2024",
        sud: { nazov: "Okresný súd Žilina" },
      },
      detail: null,
      courtRegistry: {
        status: "available",
        record: {
          registreGuid: "sud_102",
          nazov: "Okresn&#253; s&#250;d &#381;ilina",
          typSudu: null,
          skratka_string: null,
        },
      },
    });
    expect(registered?.metadata["courtRegistry"]).toMatchObject({
      nazov: "Okresný súd Žilina",
      typSudu: null,
      skratka_string: null,
    });
  });

  test("Slovak court entity round trips preserve Unicode without residue", async () => {
    await assertProperty(
      "Slovak court entity round trips preserve Unicode without residue",
      fc.property(judicialText, (text) => {
        const encodings = [
          encodeHTML(text),
          encodeHTML(` \u00a0${text}  `),
          Array.from(text)
            .map((character) => `&#${codePointOf(character)};`)
            .join(""),
          Array.from(text)
            .map((character) => `&#x${codePointOf(character).toString(16)};`)
            .join(""),
        ];
        for (const encoded of encodings) {
          const decoded = decisionFor(encoded).metadata["judge"];
          expect(decoded === text).toBe(true);
          expect(
            entityResidueIn(typeof decoded === "string" ? decoded : ""),
          ).toBeUndefined();
        }
      }),
    );
  });
});
