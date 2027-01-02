import { panic, Result } from "better-result";
import { describe, expect, it, test } from "bun:test";
import * as fc from "fast-check";
import { parseXmlDocument } from "slimdom";

import {
  FINDOK_MEMBER_FACTOR,
  readFindokOccurrences,
} from "@stll/api-contract/case-law-findok-fields";
import {
  listFindokDocumentFields,
  parseFindokDecisionXml as uncheckedParseFindokDecisionXml,
  parseFindokFiscalEntry,
  parseFindokHeadnoteXml,
} from "@stll/case-law-parsers/at-findok";
import { guardParser } from "@stll/case-law-parsers/parser-reader-guard";
import { withProjectedPlainText } from "@stll/legal-ast/document-ast";
import { assertProperty, propertyTestTimeout } from "@stll/property-testing";
import { sha256Hex } from "@stll/sha256/bun";

import { PARSER_FIXTURES_DIR } from "./parser-fixtures-dir";

const parseFindokDecisionXml = guardParser(uncheckedParseFindokDecisionXml);

const fixture = async (): Promise<string> =>
  await Bun.file(new URL("at-findok-bfg-2026.xml", PARSER_FIXTURES_DIR)).text();

describe("Austrian Findok XML parser", () => {
  it("preserves the embedded decision structure and official metadata", async () => {
    const parsed = parseFindokDecisionXml({
      caseNumber: "RV/7500368/2026",
      court: "BFG",
      decisionDate: "2026-07-14",
      decisionType: "bescheidbeschwerde - einzel - erkenntnis",
      sourceDocumentId: "b68202a0-55e4-4dea-9e93-971f0b71ae32",
      sourceUrl: "https://findok.bmf.gv.at/findok/iwg/152/152257/152257.1.pdf",
      xml: await fixture(),
    }).unwrap();

    expect(parsed.ecli).toBe("ECLI:AT:BFG:2026:RV.7500368.2026");
    expect(parsed.keywords).toEqual(["Verwaltungsstrafsachen Wien"]);
    expect(parsed.statutes).toHaveLength(2);
    expect(parsed.documentAst.blocks.at(0)).toMatchObject({
      type: "heading",
      role: "decision-title",
      plainText: "IM NAMEN DER REPUBLIK",
    });
    expect(parsed.fulltext).toContain("Entscheidungsgründe");
    expect(parsed.fulltext).toContain("Rechtliche Würdigung");
  });

  it("reads direct and wrapped segments in order and distinguishes embedded doctypes from XML declarations", () => {
    const xml = `<!-- <!DOCTYPE Segmente> --><Segmente><Segment><Grundk><matbez_erf>α</matbez_erf></Grundk><Segk>
      <txt><![CDATA[<!DOCTYPE html><html><body><p>First paragraph.</p></body></html>]]></txt>
      <txt_sub><txt><![CDATA[<body><p>Second paragraph.</p></body>]]></txt></txt_sub>
      <txtascii><![CDATA[<!DOCTYPE html>Γ]]></txtascii><txtascii_sub><txtascii>Δ</txtascii></txtascii_sub>
      <rsnr>1</rsnr><rsnr_sub><rsnr>2</rsnr></rsnr_sub>
    </Segk></Segment></Segmente>`;
    const input = {
      caseNumber: "RV/1/2026",
      court: "BFG",
      decisionDate: "2026-07-14",
      decisionType: "erkenntnis",
      sourceDocumentId: "test",
      sourceUrl: "https://findok.bmf.gv.at/",
      xml,
    };
    expect(listFindokDocumentFields(xml)).toMatchObject({
      type: "present",
      names: ["Grundk/matbez_erf", "Segk/txt", "Segk/txtascii", "Segk/rsnr"],
    });
    const decision = parseFindokDecisionXml(input).unwrap();
    expect(decision.fulltext).toBe("First paragraph.\n\nSecond paragraph.");
    expect(decision.keywords).toEqual(["α"]);
    expect(parseFindokHeadnoteXml(xml)).toMatchObject({
      legalSentence: "<!DOCTYPE html>Γ\n\nΔ",
      headnoteNumbers: ["1", "2"],
      keywords: ["α"],
    });
    for (const declaration of [
      "<!DOCTYPE Segmente>",
      '<!DOCTYPE Segmente [<!ENTITY label "value">]>',
    ]) {
      const declared = `<?xml version="1.0"?>\n<!-- <!DOCTYPE ignored> --><?meta <!DOCTYPE ignored> ?>  ${declaration}${xml}`;
      expect(parseFindokDecisionXml({ ...input, xml: declared }).isErr()).toBe(
        true,
      );
      for (const origin of ["decision", "headnote"] as const) {
        expect(parseFindokFiscalEntry(declared, origin).fiscalFields).toEqual({
          type: "invalid",
          reason: "doctype-not-allowed",
        });
      }
      expect(parseFindokHeadnoteXml(declared).fiscalFields.type).toBe(
        "invalid",
      );
    }
  });

  it("reads consecutive predefined escapes without treating them as declared entities", () => {
    const xml = `<?xml version="1.0"?><?note <!DOCTYPE ignored> ?><!-- <!DOCTYPE ignored> --><Segmente><Segment><Grundk><matbez_erf>S</matbez_erf><vgesamt_erf>R</vgesamt_erf></Grundk><Segk><txtascii>${"&lt;".repeat(200)}</txtascii></Segk></Segment></Segmente>`;
    expect(parseFindokHeadnoteXml(xml)).toMatchObject({
      legalSentence: "<".repeat(200),
      keywords: ["S"],
      references: ["R"],
      fiscalFields: { type: "present" },
    });
  });

  it("keeps fiscal fields with the entry that states them, including repeated references", () => {
    const decision = parseFindokDecisionXml({
      caseNumber: "RV/1/2026",
      court: "BFG",
      decisionDate: "2026-07-14",
      decisionType: "erkenntnis",
      sourceDocumentId: "RV1",
      sourceUrl: "https://findok.bmf.gv.at/",
      xml: `<Segmente><Segment><Grundk>
        <matbez_erf_sub><matbez_erf>α</matbez_erf></matbez_erf_sub>
        <vgesamt_erf_sub><vgesamt_erf> A  1 </vgesamt_erf><vgesamt_erf> A  1 </vgesamt_erf></vgesamt_erf_sub>
        <ngesamt_erf_sub><ngesamt_erf>§ 12</ngesamt_erf></ngesamt_erf_sub>
        <matnr_erf_sub><matnr_erf> </matnr_erf></matnr_erf_sub>
      </Grundk><Segk><txt><![CDATA[<body><p>Δ</p></body>]]></txt></Segk></Segment></Segmente>`,
    }).unwrap();
    const headnote = parseFindokHeadnoteXml(`<Segmente><Segment><Grundk>
      <fachaus_erf_sub><fachaus_erf>β</fachaus_erf></fachaus_erf_sub>
      <vgesamt_erf_sub><vgesamt_erf>B</vgesamt_erf></vgesamt_erf_sub>
      <vquelle_erf_sub><vquelle_erf/></vquelle_erf_sub>
    </Grundk><Segk><ngesamt_sub><ngesamt>§ 13</ngesamt></ngesamt_sub>
      <txtascii>Γ</txtascii></Segk></Segment></Segmente>`);
    expect(decision.keywords).toEqual(["α"]);
    if (headnote.fiscalFields.type !== "present") {
      panic("Expected a readable fiscal envelope");
    }
    expect(headnote.keywords).toEqual(["β"]);
    expect(decision.references).toEqual(["A 1"]);
    expect(headnote.references).toEqual(["B"]);
    expect(decision.fiscalFields.origin).toBe("decision");
    expect(headnote.fiscalFields.origin).toBe("headnote");
    const decisionGroups = decision.fiscalFields.groups;
    const headnoteGroups = headnote.fiscalFields.groups;
    if (
      decisionGroups.type !== "present" ||
      headnoteGroups.type !== "present"
    ) {
      panic("Expected both envelope groups");
    }
    const primary =
      decisionGroups.values.at(0) ?? panic("Missing decision group");
    const secondary =
      headnoteGroups.values.at(0) ?? panic("Missing headnote group");
    expect(primary.subjectCodes).toEqual({
      type: "blank",
      values: [{ type: "blank" }],
    });
    expect(secondary.subjectCodes).toEqual({ type: "missing" });
    expect(secondary.references).toMatchObject({
      type: "present",
      values: [{ source: { type: "blank" } }],
    });
    const resolution = {
      type: "unresolved",
      jurisdiction: "AUT",
      reason: "no_profile",
    } as const;
    const occurrence = {
      reference: { type: "present", text: " A  1 ", resolution },
      source: { type: "missing" },
    } as const;
    expect(primary.references).toEqual({
      type: "present",
      values: [occurrence, occurrence],
    });
    expect(primary.statutes).toEqual({
      type: "present",
      values: [{ type: "present", text: "§ 12", resolution }],
    });
    expect(decision.fiscalFields.segments).toMatchObject({
      type: "present",
      values: [{ statutes: { type: "missing" } }],
    });
    expect(secondary.statutes).toEqual({ type: "missing" });
    expect(headnote.fiscalFields.segments).toMatchObject({
      type: "present",
      values: [
        {
          statutes: {
            type: "present",
            values: [{ type: "present", text: "§ 13", resolution }],
          },
        },
      ],
    });
    expect(decision.statutes).toEqual(["§ 12"]);
    expect(headnote.statutes).toEqual(["§ 13"]);
  });

  it("keeps blank and missing slots aligned within each XML group", () => {
    const xml = `<Segmente><Segment><Grundk>
      <vgesamt_erf_sub><vgesamt_erf>A</vgesamt_erf><vgesamt_erf>B</vgesamt_erf><vgesamt_erf/></vgesamt_erf_sub>
      <vquelle_erf_sub><vquelle_erf> </vquelle_erf><vquelle_erf>Σ</vquelle_erf></vquelle_erf_sub>
    </Grundk><Segk><inkraftbis>31.12.7999</inkraftbis><keinrs/>
      <uebersex_net_sub><uebersex_net>Γ</uebersex_net></uebersex_net_sub>
    </Segk></Segment><Segment><Grundk><vquelle_erf_sub><vquelle_erf>Δ</vquelle_erf></vquelle_erf_sub></Grundk>
    <Segk><korrdat>01.01.2012</korrdat></Segk></Segment></Segmente>`;
    for (const origin of ["decision", "headnote"] as const) {
      const fields = parseFindokFiscalEntry(xml, origin).fiscalFields;
      if (fields.type !== "present") {
        panic("Expected both fiscal groups");
      }
      expect(fields.groups).toMatchObject({
        type: "present",
        values: [
          {
            references: {
              type: "present",
              values: [
                { reference: { text: "A" }, source: { type: "blank" } },
                {
                  reference: { text: "B" },
                  source: { type: "present", text: "Σ" },
                },
                { reference: { type: "blank" }, source: { type: "missing" } },
              ],
            },
          },
          {
            references: {
              type: "present",
              values: [
                {
                  reference: { type: "missing" },
                  source: { type: "present", text: "Δ" },
                },
              ],
            },
          },
        ],
      });
      expect(fields.segments).toMatchObject({
        type: "present",
        values: [
          {
            inkraftbis: { type: "present", values: [{ text: "31.12.7999" }] },
            keinrs: { type: "blank" },
            korrdat: { type: "missing" },
            uebersex_net: { type: "present", values: [{ text: "Γ" }] },
          },
          {
            korrdat: { type: "present", values: [{ text: "01.01.2012" }] },
            uebersex_net: { type: "missing" },
          },
        ],
      });
    }
  });

  it("keeps a wrapped docket, subject and reference with their own group", () => {
    for (const origin of ["decision", "headnote"] as const) {
      for (const index of [0, 1]) {
        const groups = ["A", "B"].map(
          (gid, slot) =>
            `<Grundk><gid>${gid}</gid>${slot === index ? "<gz_sub><gz>G</gz></gz_sub><matbez_erf>S</matbez_erf><vgesamt_erf>R</vgesamt_erf>" : ""}</Grundk>`,
        );
        const fields = parseFindokFiscalEntry(
          `<Segmente>${groups.join("")}</Segmente>`,
          origin,
        ).fiscalFields;
        const absent = { type: "missing" };
        expect(fields).toMatchObject({
          type: "present",
          groups: {
            type: "present",
            values: ["A", "B"].map((gid, slot) => ({
              envelope: {
                gid: { values: [{ text: gid }] },
                gz: slot === index ? { values: [{ text: "G" }] } : absent,
              },
              subjects: slot === index ? { values: [{ text: "S" }] } : absent,
              references:
                slot === index
                  ? { values: [{ reference: { text: "R" } }] }
                  : absent,
            })),
          },
        });
      }
    }
  });

  it("binds each statute to its segment and distinguishes absent groups", () => {
    for (const origin of ["decision", "headnote"] as const) {
      const stated = { type: "present", values: [{ text: "§ 2" }] };
      const absent = { type: "missing" };
      for (const index of [0, 1]) {
        const segments = [0, 1]
          .map(
            (slot) =>
              `<Segk>${slot === index ? "<ngesamt>§ 2</ngesamt>" : ""}</Segk>`,
          )
          .join("");
        const fields = parseFindokFiscalEntry(
          `<Segmente>${segments}</Segmente>`,
          origin,
        ).fiscalFields;
        expect(fields).toMatchObject({
          type: "present",
          groups: absent,
          segments: {
            type: "present",
            values: [0, 1].map((slot) => ({
              statutes: slot === index ? stated : absent,
            })),
          },
        });
      }
      expect(
        parseFindokFiscalEntry(
          "<Segmente><Grundk><gid/></Grundk></Segmente>",
          origin,
        ).fiscalFields,
      ).toMatchObject({
        type: "present",
        segments: absent,
        groups: {
          type: "present",
          values: [
            {
              references: absent,
              envelope: {
                gid: { type: "blank" },
                gz: absent,
                behoerde: absent,
                stammnr: absent,
                doktyptxt: absent,
                appdat: absent,
                appdatbis: absent,
              },
            },
          ],
        },
      });
    }
  });

  it.each([
    ["<wrong/>", "empty"],
    [
      '<x:Segmente xmlns:x="urn:x"><x:Grundk><x:gz>A</x:gz></x:Grundk></x:Segmente>',
      "present",
    ],
    [
      '<Segmente xmlns:x="urn:x"><Grundk><x:vgesamt_erf>A</x:vgesamt_erf></Grundk></Segmente>',
      "present",
    ],
    ["<root/>", "empty"],
    ["<Segmente/>", "empty"],
    ["<Segmente><Segment></Segmente>", "invalid"],
    ["<root><Segk/></root>", "present"],
    [
      "<Segmente><Segment><Segk><rsnr>1</rsnr></Segk></Segment></Segmente>",
      "present",
    ],
  ] as const)(
    "classifies the XML envelope before reading its fields: %s",
    (xml, expected) => {
      expect(parseFindokFiscalEntry(xml, "decision").fiscalFields.type).toBe(
        expected,
      );
      expect(parseFindokHeadnoteXml(xml).fiscalFields.type).toBe(expected);
    },
  );

  it("rejects an envelope without decision XHTML", () => {
    const parsed = parseFindokDecisionXml({
      caseNumber: "RV/7500368/2026",
      court: "BFG",
      decisionDate: "2026-07-14",
      decisionType: "erkenntnis",
      sourceDocumentId: "b68202a0-55e4-4dea-9e93-971f0b71ae32",
      sourceUrl: "https://findok.bmf.gv.at/",
      xml: "<Segmente />",
    });

    expect(Result.isError(parsed)).toBe(true);
    if (Result.isError(parsed)) {
      expect(parsed.error.message).toContain("no embedded decision XHTML");
    }
  });
});

it("excludes script and style text from embedded XHTML", () => {
  const parsed = parseFindokDecisionXml({
    caseNumber: "RV/1/2026",
    court: "BFG",
    decisionDate: "2026-07-14",
    decisionType: "erkenntnis",
    sourceDocumentId: "test",
    sourceUrl: "https://findok.bmf.gv.at/",
    xml: "<Segmente><Segk><txt><![CDATA[<body><h1>Title</h1><script>script-only</script><style>style-only</style><p>Visible<script>nested-script</script><style>nested-style</style> decision</p></body>]]></txt></Segk></Segmente>",
  }).unwrap();
  expect(parsed.documentAst.blocks.map((block) => block.plainText)).toEqual([
    "Title",
    "Visible decision",
  ]);
  expect(parsed.fulltext).toBe("Title\n\nVisible decision");
});

it("keeps a line break between the sentences it separates", async () => {
  const parsed = parseFindokDecisionXml({
    caseNumber: "RV/2100288/2018",
    court: "BFG",
    decisionDate: "2019-08-13",
    decisionType: "erkenntnis",
    sourceDocumentId: "test",
    sourceUrl: "https://findok.bmf.gv.at/",
    xml: await Bun.file(
      new URL("at-findok-bfg-umbrueche.xml", PARSER_FIXTURES_DIR),
    ).text(),
  }).unwrap();

  expect(parsed.textFidelity).toBeUndefined();
  expect(parsed.fulltext).toContain("Sitz haben.\nMit Bescheid vom25.6.2015");
  expect(parsed.fulltext).not.toMatch(/\p{Ll}{2}[.;:]\p{Lu}/u);
  expect(
    parsed.documentAst.blocks.some(
      (block) =>
        block.type === "paragraph" &&
        block.inlines.some((inline) => inline.type === "line-break"),
    ),
  ).toBe(true);
});

test(
  "Findok comments and processing instructions leave publisher fields and text intact",
  async () => {
    const read = (xml: string) => ({
      inventory: listFindokDocumentFields(xml),
      decision: parseFindokDecisionXml({
        caseNumber: "RV/1/2026",
        court: "BFG",
        decisionDate: "2026-07-14",
        decisionType: "erkenntnis",
        sourceDocumentId: "test",
        sourceUrl: "https://findok.bmf.gv.at/",
        xml,
      }).unwrap(),
      headnote: parseFindokHeadnoteXml(xml),
    });
    const sample = (marker: string) =>
      `<Segmente><Grundk>${marker}<gid>A</gid><matbez_erf>S${marker}ubject</matbez_erf><vgesamt_erf_sub>${marker}<vgesamt_erf>Actual</vgesamt_erf></vgesamt_erf_sub></Grundk><Segk>${marker}<txt_sub><txt>&lt;p&gt;First${marker} paragraph.&lt;/p&gt;</txt><txt/></txt_sub><txtascii/><txtascii>Sen${marker}tence</txtascii></Segk></Segmente>`;
    const baseline = read(sample(""));
    expect(baseline.decision.references).toEqual(["Actual"]);
    expect(baseline.headnote.legalSentence).toBe("Sentence");
    for (const entry of [baseline.decision, baseline.headnote]) {
      expect(entry.fiscalFields).toMatchObject({
        segments: {
          values: [
            {
              txt: {
                type: "present",
                values: [{ type: "present" }, { type: "blank" }],
              },
              txtascii: {
                type: "present",
                values: [{ type: "blank" }, { type: "present" }],
              },
            },
          ],
        },
      });
    }
    await assertProperty(
      "Findok comments and processing instructions leave publisher fields and text intact",
      fc.property(
        fc.array(
          fc.constantFrom(
            "Grundk",
            "vgesamt_erf",
            "Segk",
            "txt",
            "txtascii",
            "gid",
            "matbez_erf",
          ),
          { minLength: 1, maxLength: 6 },
        ),
        (names) => {
          const markup = names.map((name) => `</${name}>`).join("");
          for (const marker of [
            `<?meta > ${markup} ?>`,
            `<!-- > ${markup} -->`,
          ]) {
            expect(read(sample(marker))).toEqual(baseline);
          }
        },
      ),
    );
  },
  propertyTestTimeout(30_000),
);

it("projects complete subtree text only through official unqualified paths", () => {
  const xml = `<Segmente xmlns:ext="urn:other"><Grundk>
    <extra><ecli>X</ecli><vgesamt_erf>wrong</vgesamt_erf><Grundk><ecli>wrong</ecli></Grundk></extra>
    <ecli>Y</ecli><ext:vgesamt_erf>other</ext:vgesamt_erf>
    <vgesamt_erf xmlns="urn:other">other</vgesamt_erf>
    <gz_sub><vgesamt_erf>other</vgesamt_erf></gz_sub>
    <vgesamt_erf><code>R</code></vgesamt_erf><vquelle_erf>official</vquelle_erf>
    <ngesamt_erf>§ <b>12</b></ngesamt_erf>
    <matbez_erf>A<b>B<i>C</i>D</b>E<c>F</c>G</matbez_erf>
    </Grundk><Segk><extra><txtascii>other</txtascii></extra><txtascii>A<b>B</b>C</txtascii></Segk></Segmente>`;
  expect(parseFindokFiscalEntry(xml, "decision")).toMatchObject({
    ecli: "Y",
    references: ["R"],
    statutes: ["§ 12"],
    keywords: ["ABCDEFG"],
    fiscalFields: {
      groups: {
        values: [
          {
            references: {
              values: [
                { reference: { text: "R" }, source: { text: "official" } },
              ],
            },
          },
        ],
      },
    },
  });
  expect(parseFindokHeadnoteXml(xml).legalSentence).toBe("ABC");
  const inventory = listFindokDocumentFields(xml);
  if (inventory.type !== "present") {
    panic("Missing nested inventory");
  }
  expect(inventory.names).toContain("Grundk/vgesamt_erf");
  expect(
    inventory.occurrences.filter(
      (field) =>
        field.namespaceIndex !== null &&
        inventory.namespaces[field.namespaceIndex] === "urn:other",
    ),
  ).toHaveLength(2);
});

it("keeps extension paths distinct from listing fields and official XML fields", () => {
  const long = "x".repeat(4096);
  const elements = [
    "<gz>1</gz>",
    "<extension><gz>2</gz></extension>",
    "<Grundk><extra><gz>3</gz></extra></Grundk>",
    "<Grundk><gz>4</gz></Grundk>",
    '<extension xmlns="urn:one"><gz>5</gz></extension>',
    '<extension xmlns="urn:two"><gz>6</gz></extension>',
    `<${long}><gz>7</gz><gz>8</gz></${long}>`,
  ];
  const inventory = (parts: string[]) => {
    const entry = listFindokDocumentFields(
      `<Segmente>${parts.join("")}</Segmente>`,
    );
    if (entry.type !== "present") {
      return panic("Missing extension inventory");
    }
    return entry.names.filter((key) => key.endsWith("gz")).toSorted();
  };
  const names = inventory(elements);
  expect(names).toHaveLength(elements.length);
  expect(names).not.toContain("gz");
  expect(names).toContain("Grundk/gz");
  expect(names).toContain("xml/Segmente/gz");
  expect(names).toContain("xml/Segmente/extension/gz");
  expect(names).toContain("xml/Segmente/Grundk/extra/gz");
  expect(names).toEqual(inventory(elements.toReversed()));
  expect(names.every((name) => name.length < 256)).toBe(true);
});

it("deduplicates statutes at their first position across alternating group kinds", () => {
  const groups = [
    "<Segk><ngesamt_sub><ngesamt>B</ngesamt><ngesamt> A </ngesamt></ngesamt_sub></Segk>",
    "<Grundk><ngesamt_erf>C</ngesamt_erf><ngesamt_erf>B</ngesamt_erf></Grundk>",
    "<Segk><ngesamt>D</ngesamt></Segk>",
    "<Grundk><ngesamt_erf>A</ngesamt_erf></Grundk>",
  ];
  for (const origin of ["decision", "headnote"] as const) {
    for (const { order, expected } of [
      { order: groups, expected: ["B", "A", "C", "D"] },
      { order: groups.toReversed(), expected: ["A", "D", "C", "B"] },
    ]) {
      const xml = `<Segmente>${order.map((group) => `<Segment>${group}</Segment>`).join("")}</Segmente>`;
      expect(parseFindokFiscalEntry(xml, origin).statutes).toEqual(expected);
    }
  }
});

it("stores the fiscal inventory in linear space at depth 50", () => {
  const size = (depth: number) => {
    const xml = `<Segmente>${"<extension>".repeat(depth)}X${"</extension>".repeat(depth)}</Segmente>`;
    const inventory = listFindokDocumentFields(xml);
    if (inventory.type !== "present") {
      return panic("Missing nested inventory");
    }
    expect(inventory.occurrences).toHaveLength(depth + 1);
    return JSON.stringify(inventory.occurrences).length;
  };
  expect(size(50)).toBeLessThan(2.1 * size(25));
});

test(
  "Findok namespace storage grows with declarations and nodes independently",
  async () => {
    await assertProperty(
      "Findok namespace storage grows with declarations and nodes independently",
      fc.property(
        fc.integer({ min: 64, max: 4096 }),
        fc.integer({ min: 2, max: 128 }),
        (length, count) => {
          const uri = `urn:${"n".repeat(length)}`;
          const xml = `<Segmente><extension xmlns="${uri}">${"<child/>".repeat(count)}</extension></Segmente>`;
          const inventory = listFindokDocumentFields(xml);
          if (inventory.type !== "present") {
            panic("Missing namespace inventory");
          }
          expect(inventory.namespaces).toEqual([uri]);
          expect(
            inventory.occurrences
              .slice(1)
              .every((field) => field.namespaceIndex === 0),
          ).toBe(true);
          // The URI occurs once in the declaration and once in the table.
          expect(JSON.stringify(inventory).split(uri)).toHaveLength(3);
          expect(JSON.stringify(inventory).length).toBeLessThan(
            2 * uri.length + 256 * (count + 3),
          );
        },
      ),
    );
  },
  propertyTestTimeout(15_000),
);

it("reads deeply nested fiscal XML and embedded XHTML inside Result", () => {
  const depth = 4096;
  const xhtml = `${"<div>".repeat(depth)}<p>First</p>${"</div>".repeat(depth)}<p>Last</p>`;
  const xml = `<Segmente><Segk>${"<txt_sub>".repeat(depth)}<txt><![CDATA[${xhtml}]]></txt>${"</txt_sub>".repeat(depth)}</Segk></Segmente>`;
  const read = Result.try(() =>
    parseFindokDecisionXml({
      caseNumber: "RV/1/2026",
      court: "BFG",
      decisionDate: "2026-07-14",
      decisionType: "erkenntnis",
      sourceDocumentId: "test",
      sourceUrl: "https://findok.bmf.gv.at/",
      xml,
    }),
  );
  expect(read.isOk()).toBe(true);
  expect(read.unwrap().unwrap().fulltext).toBe("First\n\nLast");
});

test(
  "Findok bounds work and inventory bytes for wide deep and attribute-rich members",
  async () => {
    await assertProperty(
      "Findok bounds work and inventory bytes for wide deep and attribute-rich members",
      fc.property(
        fc.record({
          width: fc.integer({ min: 0, max: 512 }),
          depth: fc.integer({ min: 0, max: 128 }),
          length: fc.integer({ min: 1, max: 1024 }),
          count: fc.integer({ min: 0, max: 128 }),
        }),
        ({ width, depth, length, count }) => {
          const name = "x".repeat(length);
          const attributes = Array.from(
            { length: count },
            (_, index) => ` a${index}="Ω"`,
          ).join("");
          const xml = `<Segmente><Grundk>${"<z>".repeat(depth)}<${name}${attributes}/>${"</z>".repeat(depth)}${"<x/>".repeat(width)}</Grundk></Segmente>`;
          const root =
            parseXmlDocument(xml).documentElement ??
            panic("Missing fiscal root");
          const { entry, usage } = readFindokOccurrences(
            () => root,
            xml,
            sha256Hex,
          );
          const limit =
            new TextEncoder().encode(xml).byteLength * FINDOK_MEMBER_FACTOR;
          expect(usage.limit).toBe(limit);
          expect(usage.spent).toBeLessThanOrEqual(limit);
          if (entry.type === "invalid") {
            expect(entry.reason).toBe("over-budget");
            return;
          }
          const { occurrences, namespaces, names, prefixes } = entry;
          expect(occurrences).toHaveLength(width + depth + 3);
          expect(
            new TextEncoder().encode(
              JSON.stringify({ occurrences, namespaces, names, prefixes }),
            ).byteLength,
          ).toBeLessThanOrEqual(usage.spent);
        },
      ),
    );
  },
  propertyTestTimeout(30_000),
);

it("interns long field prefixes once for attribute inventory", () => {
  const name = "x".repeat(4096);
  const attributes = Array.from(
    { length: 256 },
    (_, index) => ` a${index}="v"`,
  ).join("");
  const inventory = listFindokDocumentFields(
    `<Segmente><Grundk><${name}${attributes}/></Grundk></Segmente>`,
  );
  if (inventory.type !== "present") {
    panic("Missing long field inventory");
  }
  expect(inventory.prefixes).toEqual([`Grundk/${name}`]);
  const stable = `#${sha256Hex(`Grundk/${name}`)}/@a255`;
  expect(inventory.names).toContain(stable);
  const other = "y".repeat(100);
  const reordered = listFindokDocumentFields(
    `<Segmente><Grundk><${other} a255="x"/><${name} a255="y"/></Grundk></Segmente>`,
  );
  if (reordered.type !== "present") {
    panic("Missing reordered inventory");
  }
  expect(reordered.names).toContain(stable);
  expect(reordered.names).toContain(`#${sha256Hex(`Grundk/${other}`)}/@a255`);
});

it("refuses dense group projections before DOM allocation and inventory", () => {
  const xml = `<Segmente>${"<Segk/>".repeat(100)}</Segmente>`;
  let reads = 0;
  const { entry } = readFindokOccurrences(
    () => {
      reads++;
      return parseXmlDocument(xml).documentElement;
    },
    xml,
    sha256Hex,
  );
  expect(reads).toBe(0);
  const expected = { type: "invalid", reason: "over-budget" } as const;
  expect(entry).toEqual(expected);
  expect(listFindokDocumentFields(xml)).toEqual(expected);
  expect(parseFindokHeadnoteXml(xml).fiscalFields).toEqual(expected);
  expect(parseFindokFiscalEntry(xml, "decision").fiscalFields).toEqual(
    expected,
  );
});

it("limits group reservations incrementally when the initial shape fits", () => {
  const xml = `<Segmente>${"<Segk> </Segk>".repeat(100)}</Segmente>`;
  let reads = 0;
  const { entry, usage } = readFindokOccurrences(
    () => {
      reads++;
      return parseXmlDocument(xml).documentElement;
    },
    xml,
    sha256Hex,
  );
  expect(reads).toBe(1);
  expect(usage.spent).toBeLessThanOrEqual(usage.limit);
  expect(entry).toEqual({ type: "invalid", reason: "over-budget" });
  expect(listFindokDocumentFields(xml)).toEqual(entry);
});

describe("raised and lowered signs in Findok text fidelity", () => {
  const parseBody = (body: string) =>
    parseFindokDecisionXml({
      caseNumber: "RV/1/2026",
      court: "BFG",
      decisionDate: "2026-07-14",
      decisionType: "erkenntnis",
      sourceDocumentId: "test",
      sourceUrl: "https://findok.bmf.gv.at/",
      xml: `<Segmente><Segk><txt><![CDATA[<body>${body}</body>]]></txt></Segk></Segmente>`,
    }).unwrap();

  it.each([
    ["a power", "<p>Fläche 10<sup>6</sup> m</p>", "Fläche 10^6 m"],
    ["a negative power", "<p>Wert 10<sup>-3</sup> m</p>", "Wert 10^-3 m"],
    ["a Unicode power", "<p>Wert 10\u2076 Euro</p>", "Wert 10^6 Euro"],
    [
      "a raised note sign behind a number",
      "<p>im Jahr 2012<sup>3</sup> und</p>",
      "im Jahr 2012^3 und",
    ],
    [
      "a raised note sign behind a word",
      "<p>laut Gutachten<sup>1)</sup> und</p>",
      "laut Gutachten1) und",
    ],
    [
      "a lowered sign",
      "<p>Ausstoß von CO<sub>2</sub> und 10<sub>2</sub> im Jahr</p>",
      "Ausstoß von CO2 und 102 im Jahr",
    ],
    [
      "a caret the document itself prints when kept",
      "<p>Wert 10^6 Euro</p>",
      "Wert 10^6 Euro",
    ],
  ] as const)(
    "reports no fidelity mismatch for %s",
    (_kind, body, expected) => {
      const parsed = parseBody(`<p>Vortext.</p>${body}<p>Schluss.</p>`);
      const stored = withProjectedPlainText(parsed.documentAst)
        .blocks.map(({ plainText }) => plainText)
        .join("\n\n");
      expect(parsed.textFidelity).toBeUndefined();
      expect(parsed.fulltext).toBe(stored);
      expect(parsed.fulltext).toContain(expected);
    },
  );

  // The check compares characters; the blanks the reader wrote stay stored.
  it.each([
    ["a blank before a line break", "<p>vor <br/>nach</p>", ["vor \nnach"]],
    ["a letter-spaced heading", "<h1>T E I L</h1>", ["T E I L"]],
    [
      "letter-spaced paragraphs",
      "<p>E R K E N N T</p><p>N I S</p>",
      ["E R K E N N T", "N I S"],
    ],
  ] as const)("keeps the stored text of %s", (_kind, body, expected) => {
    const parsed = parseBody(body);
    expect(parsed.textFidelity).toBeUndefined();
    expect(parsed.fulltext).toBe(expected.join("\n\n"));
    expect(parsed.documentAst.blocks.map(({ plainText }) => plainText)).toEqual(
      [...expected],
    );
  });

  it.each([
    [
      "a lost digit of the power",
      "<p>Wert 10<sup><template>6</template></sup> Euro</p>",
      { status: "mismatch", missingChars: 1, extraChars: 0 },
    ],
    [
      "a lost second digit of a two-digit power",
      "<p>Wert 10<sup>1<template>6</template></sup> Euro</p>",
      { status: "mismatch", missingChars: 1, extraChars: 0 },
    ],
    [
      "a printed caret dropped from 10^6 to 106",
      "<p>Wert 10<template>^</template>6 Euro</p>",
      { status: "mismatch", missingChars: 1, extraChars: 0 },
    ],
    [
      "a lost word beside a power",
      "<p>Wert 10<sup>6</sup> <template>Euro</template> gezahlt</p>",
      { status: "mismatch", missingChars: 4, extraChars: 0 },
    ],
  ] as const)(
    "reports exact character loss for %s",
    (_kind, body, expected) => {
      const parsed = parseBody(body);
      expect(parsed.textFidelity).toMatchObject(expected);
    },
  );
});
