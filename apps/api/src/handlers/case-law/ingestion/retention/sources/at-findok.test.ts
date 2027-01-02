import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import {
  FINDOK_ENVELOPE_FIELDS,
  FINDOK_FISCAL_FIELDS,
  FINDOK_SEGMENT_FIELDS,
} from "@stll/api-contract/case-law-findok-fields";
import type { IngestionResult } from "@stll/case-law-ingestion-core/ingestion-types";
import { encodeSourceRawEnvelope } from "@stll/case-law-ingestion-core/source-raw-envelope";
import { listFindokDocumentFields } from "@stll/case-law-parsers/at-findok";
import { validateAst } from "@stll/case-law-parsers/validate-ast";
import { hasUsableAst } from "@stll/legal-ast/document-ast";
import { assertProperty, propertyTestTimeout } from "@stll/property-testing";

import {
  assembleAtFindokDecision,
  parseFindokManifest,
} from "@/api/handlers/case-law/ingestion/adapters/at-findok";
import { atFindokRetention } from "@/api/handlers/case-law/ingestion/retention/sources/at-findok";
import { loadDocxArchive } from "@/api/lib/docx-archive";
import { atFindokFixture } from "@/api/tests/helpers/case-law-enrolled-fixtures";

const PARSERS_DIR = new URL("../../parsers/__fixtures__/", import.meta.url);

/** The manifest row the adapter tests pair with the recorded documents. */
const MANIFEST_ITEM = {
  stammNr: 152_257,
  pathZip: "152/152257/152257.zip",
  pathPdf: "152/152257/152257.1.pdf",
  dokumenttyp: "Bescheidbeschwerde - Einzel - Erkenntnis",
  behoerde: "BFG",
  appdat: "14.07.2026",
  gz: "RV/7500368/2026",
  titel: "Parkometerfall, 15 Minuten-Parkscheine verwendet",
  gueltigAb: "",
  inFindokSeitDate: "2026-08-06T14:54:41.882132",
  inFindokSeit: "06.08.2026 02:54:41",
  gueltig: true,
  dokumentId: "b68202a0-55e4-4dea-9e93-971f0b71ae32",
} as const;

const listedItem = (row: Readonly<Record<string, unknown>>) => {
  const item = parseFindokManifest(
    "bfg",
    JSON.stringify({ generierungsdatum: "07.08.2026 06:16", data: [row] }),
  ).items.at(0);
  if (item === undefined) {
    throw new Error("the manifest fixture states no row");
  }
  return item;
};

const project = async (sourceRaw: string) => {
  if (atFindokRetention.type !== "checked") {
    throw new Error("Findok decisions are checked");
  }
  return await atFindokRetention.project(sourceRaw, { sourceRawObjects: {} });
};

const expectRetained = async (decision: IngestionResult) => {
  const ast = decision.documentAst;
  expect(hasUsableAst(ast)).toBe(true);
  const projection = await project(decision.sourceRaw ?? "");
  if (projection.type !== "source") {
    throw new Error(
      `no publisher text projected: ${JSON.stringify(projection)}`,
    );
  }
  const result = validateAst(projection.source, ast.blocks, projection.options);
  expect(
    result.ok,
    `retained ${result.stats.retainedPct.toFixed(1)}%, missing ${result.stats.missingWords.join(", ")}`,
  ).toBe(true);
};

describe("Findok retention projection", () => {
  test("checks direct and wrapped decision paragraphs in publisher order", async () => {
    const projection = await project(
      encodeSourceRawEnvelope({
        listing: "{}",
        "document-xml":
          "<Segmente><Segment><Segk><extra>X</extra><?meta > </Segk> ?><txt id='42'><![CDATA[<body><p>First paragraph.</p></body>]]></txt><txt_sub><txt><![CDATA[<body><p>Second paragraph.</p></body>]]></txt></txt_sub></Segk></Segment></Segmente>",
      }),
    );
    expect(projection).toMatchObject({
      type: "source",
      source: { paragraphs: ["First paragraph.", "Second paragraph."] },
    });
  });

  test("the synthetic decision keeps its publisher text", async () => {
    await expectRetained(await atFindokFixture().buildDecision());
  });

  test("at-findok-bfg-2026.xml keeps its publisher text", async () => {
    await expectRetained(
      assembleAtFindokDecision(
        { collection: "bfg", item: listedItem(MANIFEST_ITEM) },
        {
          documentXml: await Bun.file(
            new URL("at-findok-bfg-2026.xml", PARSERS_DIR),
          ).text(),
        },
      ),
    );
  });

  test("a Findok decision with powers, raised note signs, and lowered signs keeps its publisher text", async () => {
    const baseXml = await Bun.file(
      new URL("at-findok-bfg-2026.xml", PARSERS_DIR),
    ).text();
    const xmlWithScripts = baseXml.replace(
      "&lt;/body&gt;",
      () =>
        `${Bun.escapeHTML("<p>Die Anlage erzeugte 10<sup>6</sup> kWh im Jahr 2012<sup>3</sup> bei CO<sub>2</sub>-Ausstoß.</p>")}&lt;/body&gt;`,
    );
    const decision = assembleAtFindokDecision(
      { collection: "bfg", item: listedItem(MANIFEST_ITEM) },
      { documentXml: xmlWithScripts },
    );
    expect(decision.metadata["textFidelity"]).toBeUndefined();
    expect(decision.fulltext).toContain("10^6 kWh im Jahr 2012^3 bei CO2");
    await expectRetained(decision);
  });

  test("at-findok-152649.zip keeps its publisher text", async () => {
    const archive = await loadDocxArchive(
      await Bun.file(new URL("at-findok-152649.zip", PARSERS_DIR)).bytes(),
      { maxEntries: 20, maxEntryBytes: 4_000_000, maxTotalBytes: 4_000_000 },
    );
    const documentXml = await archive.readEntryString(
      "Gesamt/152649.Entscheidungstext.xml",
    );
    const headnoteXml = await archive.readEntryString(
      "Gesamt/152649.Rechtssaetze.xml",
    );
    if (documentXml === null || headnoteXml === null) {
      throw new Error("the captured archive is missing an entry");
    }
    await expectRetained(
      assembleAtFindokDecision(
        {
          collection: "bfg",
          item: listedItem({
            ...MANIFEST_ITEM,
            stammNr: 152_649,
            appdat: "10.09.2026",
            pathZip: "152/152649/152649.zip",
            pathPdf: "152/152649/152649.1.pdf",
            gz: "RV/2100968/2026",
            dokumentId: "ffa6f670-dc36-42cc-ae37-52683327a048",
          }),
        },
        { documentXml, headnoteXml },
      ),
    );
  });

  test("reports a document that lost its longest paragraph", async () => {
    const decision = assembleAtFindokDecision(
      { collection: "bfg", item: listedItem(MANIFEST_ITEM) },
      {
        documentXml: await Bun.file(
          new URL("at-findok-bfg-2026.xml", PARSERS_DIR),
        ).text(),
      },
    );
    const projection = await project(decision.sourceRaw ?? "");
    if (projection.type !== "source") {
      throw new Error("the recorded decision projects publisher text");
    }
    const blocks = decision.documentAst.blocks;
    const longest = blocks
      .toSorted((left, right) => right.plainText.length - left.plainText.length)
      .at(0);
    expect(
      validateAst(
        projection.source,
        blocks.filter((block) => block !== longest),
        projection.options,
      ).ok,
    ).toBe(false);
  });

  test("reads the embedded XHTML, not the envelope's bookkeeping", async () => {
    const projection = await project(
      (await atFindokFixture().buildDecision()).sourceRaw ?? "",
    );
    if (projection.type !== "source" || typeof projection.source === "string") {
      throw new Error("the Findok projection states paragraphs");
    }
    const text = projection.source.paragraphs.join("\n");
    expect(text).toContain("Die Beschwerde wird als unbegründet");
    expect(text).not.toContain("dce662f0");
  });

  test("a parse that dropped a top-level heading reads as lost text", async () => {
    const heading =
      "Bundesfinanzgericht entscheidet über die Beschwerde der Gesellschaft gegen den Bescheid des Finanzamtes betreffend Umsatzsteuer für die Jahre zweitausendzwanzig bis zweitausenddreiundzwanzig";
    const body = "Die Beschwerde wird als unbegründet abgewiesen.";
    const xhtml = `<html><body><h1>${heading}</h1><p>${body}</p></body></html>`;
    const projection = await project(
      encodeSourceRawEnvelope({
        listing: "{}",
        "document-xml": `<Segmente><Segment><Segk><txt>${Bun.escapeHTML(xhtml)}</txt></Segk></Segment></Segmente>`,
      }),
    );
    if (projection.type !== "source") {
      throw new Error(`projection answered ${projection.type}`);
    }
    const kept = (text: string) => ({
      id: "p1",
      anchorId: "p1",
      type: "paragraph" as const,
      plainText: text,
      inlines: [{ type: "text" as const, text }],
    });
    expect(
      validateAst(projection.source, [kept(body)], projection.options).ok,
    ).toBe(false);
    expect(
      validateAst(
        projection.source,
        [kept(heading), { ...kept(body), id: "p2", anchorId: "p2" }],
        projection.options,
      ).ok,
    ).toBe(true);
  });

  test("states why a raw holds no decision text", async () => {
    expect(await project("not an envelope")).toEqual({
      type: "unreadable",
      reason: "unreadable-envelope",
    });
    expect(await project(encodeSourceRawEnvelope({ listing: "{}" }))).toEqual({
      type: "no-text",
      reason: "not-published",
    });
    expect(
      await project(
        encodeSourceRawEnvelope({
          listing: "{}",
          "document-xml": "<Segmente><Segment><Segk/></Segment></Segmente>",
        }),
      ),
    ).toEqual({ type: "unreadable", reason: "missing-text-part" });
  });
});

const headerNames = [
  ...Object.values(FINDOK_ENVELOPE_FIELDS),
  ...Object.values(FINDOK_FISCAL_FIELDS),
];
const segmentNames = Object.values(FINDOK_SEGMENT_FIELDS);

const wrappedField = (name: string, depth: number) => {
  let value = name;
  if (name === "txt") {
    value = "&lt;body&gt;&lt;p&gt;Decision paragraph.&lt;/p&gt;&lt;/body&gt;";
  } else if (name === "stammnr") {
    value = String(MANIFEST_ITEM.stammNr);
  } else if (name === "behoerde") {
    value = MANIFEST_ITEM.behoerde;
  } else if (name === "appdat") {
    value = MANIFEST_ITEM.appdat;
  } else if (name === "gz") {
    value = MANIFEST_ITEM.gz;
  }
  const open = `<${name}_sub>`.repeat(depth);
  const close = `</${name}_sub>`.repeat(depth);
  return `${open}<${name}>${value}</${name}>${close}`;
};

test(
  "Findok preserves every field through nested repetition wrappers",
  async () => {
    const payload = {
      collection: "bfg",
      item: listedItem(MANIFEST_ITEM),
    } as const;
    const xmlAt = (depth: number) =>
      `<Segmente><Segment><Grundk>${headerNames.map((name) => wrappedField(name, depth)).join("")}</Grundk><Segk>${segmentNames.map((name) => wrappedField(name, depth)).join("")}</Segk></Segment></Segmente>`;
    const baseline = assembleAtFindokDecision(payload, {
      documentXml: xmlAt(0),
      headnoteXml: xmlAt(0),
    });
    const names = [
      ...headerNames.map((name) => `Grundk/${name}`),
      ...segmentNames.map((name) => `Segk/${name}`),
    ];
    expect(baseline.metadata).toMatchObject({
      keywords: ["matbez_erf", "fachaus_erf"],
      references: ["vgesamt_erf"],
      statutes: ["ngesamt_erf", "ngesamt"],
    });
    await assertProperty(
      "Findok preserves every field through nested repetition wrappers",
      fc.property(fc.integer({ min: 0, max: 4 }), async (depth) => {
        const xml = xmlAt(depth);
        expect(listFindokDocumentFields(xml)).toMatchObject({
          type: "present",
          names,
        });
        const decision = assembleAtFindokDecision(payload, {
          documentXml: xml,
          headnoteXml: xml,
        });
        expect(decision.metadata).toMatchObject({
          keywords: ["matbez_erf", "fachaus_erf"],
          references: ["vgesamt_erf"],
          statutes: ["ngesamt_erf", "ngesamt"],
        });
        expect(decision.textFields).toEqual(baseline.textFields);
        expect(decision.fulltext).toBe("Decision paragraph.");
        expect(await project(decision.sourceRaw ?? "")).toMatchObject({
          type: "source",
          source: { paragraphs: ["Decision paragraph."] },
        });
      }),
    );
  },
  propertyTestTimeout(30_000),
);

test("Findok preserves text beside extension subtrees and empty wrappers", async () => {
  const xml =
    "<Segmente><Segk><extra><txt>Other</txt></extra><txt_sub/><txt>&lt;p&gt;Decision <b>paragraph</b>.&lt;/p&gt;</txt></Segk></Segmente>";
  expect(
    await project(
      encodeSourceRawEnvelope({ listing: "{}", "document-xml": xml }),
    ),
  ).toMatchObject({
    type: "source",
    source: { paragraphs: ["Decision paragraph."] },
  });
});

test("Findok retention distinguishes an unreadable decision from a missing one", async () => {
  const payload = {
    collection: "bfg",
    item: listedItem(MANIFEST_ITEM),
  } as const;
  const failure = {
    type: "invalid",
    reason: "archive-read-failed",
    archiveHash: "a".repeat(64),
  } as const;
  const unreadable = assembleAtFindokDecision(payload, {
    documentXml: failure,
    headnoteXml: "<root/>",
  });
  expect(await project(unreadable.sourceRaw ?? "")).toEqual({
    type: "unreadable",
    reason: "unreadable-document",
  });
  const absent = assembleAtFindokDecision(payload, { headnoteXml: "<root/>" });
  expect(await project(absent.sourceRaw ?? "")).toEqual({
    type: "no-text",
    reason: "not-published",
  });
  const readable = assembleAtFindokDecision(payload, {
    documentXml:
      "<Segmente><Segk><txt>&lt;p&gt;Text&lt;/p&gt;</txt></Segk></Segmente>",
    headnoteXml: failure,
  });
  expect(await project(readable.sourceRaw ?? "")).toMatchObject({
    type: "source",
    source: { paragraphs: ["Text"] },
  });
});

test("Findok retention contains deeply nested HTML serialization failures", async () => {
  const depth = 4096;
  const xhtml = `${"<div>".repeat(depth)}<p>Text</p>${"</div>".repeat(depth)}`;
  const xml = `<Segmente><Segk><txt><![CDATA[${xhtml}]]></txt></Segk></Segmente>`;
  const result = await project(
    encodeSourceRawEnvelope({ listing: "{}", "document-xml": xml }),
  );
  if (result.type === "source") {
    expect(result.source).toMatchObject({ paragraphs: ["Text"] });
  } else {
    expect(result).toEqual({
      type: "unreadable",
      reason: "unreadable-document",
    });
  }
});

test.each(["<Segmente><Segk></Segmente>", "<Segmente/><Segmente/>"])(
  "Findok distinguishes invalid member XML %s from envelope failure",
  async (xml) => {
    expect(
      await project(
        encodeSourceRawEnvelope({ listing: "{}", "document-xml": xml }),
      ),
    ).toEqual({ type: "unreadable", reason: "unreadable-document" });
  },
);

test("Findok retention respects the same group reservation as inventory", async () => {
  const xml = `<Segmente><Segk><txt>&lt;p&gt;Text&lt;/p&gt;</txt></Segk>${"<Segk> </Segk>".repeat(100)}</Segmente>`;
  expect(listFindokDocumentFields(xml)).toEqual({
    type: "invalid",
    reason: "over-budget",
  });
  expect(
    await project(
      encodeSourceRawEnvelope({ listing: "{}", "document-xml": xml }),
    ),
  ).toEqual({ type: "no-text", reason: "over-check-budget" });
});
