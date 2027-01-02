import { panic } from "better-result";
import { describe, expect, it, spyOn } from "bun:test";
import * as fc from "fast-check";
import * as v from "valibot";

import {
  FINDOK_MEMBER_FACTOR,
  FINDOK_MEMBER_FAILURE_PART,
  type FindokOccurrence,
  findokOccurrencePath,
} from "@stll/api-contract/case-law-findok-fields";
import { PublisherPageError } from "@stll/case-law-adapters/publisher-page";
import { readPublisherCooldown } from "@stll/case-law-adapters/publisher-policy";
import { getIngestionDiagnosticsSink } from "@stll/case-law-ingestion-core/ingestion-diagnostics-sink";
import {
  decodeSourceRawEnvelope,
  PUBLISHER_REQUEST,
} from "@stll/case-law-ingestion-core/ingestion-types";
import {
  ITEM_BUILD_FAILURE_KIND,
  planIdentityFailures,
} from "@stll/case-law-ingestion-core/item-build-failure";
import { listFindokDocumentFields } from "@stll/case-law-parsers/at-findok";
import { AST_CONTENT_LOST } from "@stll/case-law-parsers/validate-ast";
import { ZipArchive } from "@stll/docx-core/zip";
import { assertProperty, propertyTestTimeout } from "@stll/property-testing";
import { sha256Hex } from "@stll/sha256/bun";

import {
  assembleAtFindokDecision,
  atFindokNextSlice,
  atFindokPreviousSlice,
  createAtFindokAdapter,
  parseFindokDocketLine,
  parseFindokManifest,
} from "@/api/handlers/case-law/ingestion/adapters/at-findok";
import { registerSharedPublisherGate } from "@/api/handlers/case-law/ingestion/adapters/publisher-request-gate";
import { toPlainText } from "@/api/lib/case-law/plain-text";
import { loadDocxArchive } from "@/api/lib/docx-archive";
import { readOfResponse } from "@/api/tests/helpers/publisher-read";

registerSharedPublisherGate();

const storedMemberSchema = v.object({
  encoding: v.literal("percent"),
  namespaces: v.array(v.string()),
  occurrences: v.array(
    v.object({
      parent: v.nullable(v.number()),
      name: v.string(),
      localName: v.string(),
      ordinal: v.number(),
      namespaceIndex: v.nullable(v.number()),
      attributes: v.array(v.object({ name: v.string(), value: v.string() })),
      text: v.object({
        type: v.picklist(["blank", "present"]),
        runs: v.array(v.object({ beforeChild: v.number(), value: v.string() })),
      }),
    }),
  ),
});

const fromStored = (member: v.InferOutput<typeof storedMemberSchema>) =>
  serializeOccurrences(
    member.occurrences.map((field) => ({
      ...field,
      attributes: field.attributes.map(({ name, value }) => ({
        name,
        value: decodeURIComponent(value),
      })),
      text: {
        type: field.text.type,
        runs: field.text.runs.map(({ beforeChild, value }) => ({
          beforeChild,
          value: decodeURIComponent(value),
        })),
      },
    })),
    member.namespaces.map((uri) => decodeURIComponent(uri)),
  );

// Independent inverse of the flat inventory for bounded generated trees.
const serializeOccurrences = (
  entries: FindokOccurrence[],
  namespaces: readonly string[],
) => {
  const expectedNamespaces: string[] = [];
  const render = (
    index: number,
    inherited: ReadonlyMap<string, string>,
  ): string => {
    const field = entries.at(index) ?? panic("Missing occurrence");
    const bindings = new Map(inherited);
    for (const { name, value } of field.attributes) {
      if (name === "xmlns" || name.startsWith("xmlns:")) {
        bindings.set(name.slice("xmlns:".length), value);
      }
    }
    const colon = field.name.indexOf(":");
    const uri = bindings.get(colon === -1 ? "" : field.name.slice(0, colon));
    if (uri && !expectedNamespaces.includes(uri)) {
      expectedNamespaces.push(uri);
    }
    expect(field.localName).toBe(field.name.slice(colon + 1));
    expect(field.namespaceIndex).toBe(
      uri ? expectedNamespaces.indexOf(uri) : null,
    );
    const previous = entries
      .slice(0, index)
      .filter(
        (entry) => entry.parent === field.parent && entry.name === field.name,
      );
    expect(field.ordinal).toBe(previous.length + 1);
    const attributes = field.attributes
      .map(({ name, value }) => ` ${name}="${Bun.escapeHTML(value)}"`)
      .join("");
    const children = entries.flatMap((entry, child) =>
      entry.parent === index ? [child] : [],
    );
    const content = field.text.runs;
    const runAt = (offset: number) =>
      Bun.escapeHTML(
        content.find((run) => run.beforeChild === offset)?.value ?? "",
      );
    const body = children
      .map((child, offset) => `${runAt(offset)}${render(child, bindings)}`)
      .join("");
    return `<${field.name}${attributes}>${body}${runAt(children.length)}</${field.name}>`;
  };
  const xml = render(0, new Map());
  expect(namespaces).toEqual(expectedNamespaces);
  return xml;
};

const LISTING_CREDIT = {
  publisher: "Bundesministerium für Finanzen, Findok",
  licence: "CC-BY-4.0",
  adaptation: { type: "unmodified" },
} as const;
const DECISION_CREDIT = {
  ...LISTING_CREDIT,
  adaptation: { type: "adapted" },
} as const;
const DOCUMENT_ID = "b68202a0-55e4-4dea-9e93-971f0b71ae32";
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
  dokumentId: DOCUMENT_ID,
} as const;

const xmlFixture = async (): Promise<string> =>
  await Bun.file(
    new URL("../parsers/__fixtures__/at-findok-bfg-2026.xml", import.meta.url),
  ).text();

const manifestResponse = (
  items: readonly unknown[] = [MANIFEST_ITEM],
): Response =>
  new Response(
    Bun.gzipSync(
      JSON.stringify({ generierungsdatum: "07.08.2026 06:16", data: items }),
    ),
  );

const detailResponse = async (): Promise<Response> => {
  const zip = new ZipArchive();
  zip.set("Gesamt/152257.Entscheidungstext.xml", await xmlFixture());
  return new Response(await zip.generate({ compression: "store" }));
};

const reconciliationOf = (adapter: ReturnType<typeof createAtFindokAdapter>) =>
  adapter.reconciliation;

describe("Austrian Findok adapter", () => {
  it("quarantines a rejected title while storing later items and advancing the cursor", async () => {
    const poisonId = "b68202a0-55e4-4dea-9e93-971f0b71ae33";
    const poison = {
      ...MANIFEST_ITEM,
      dokumentId: poisonId,
      titel: "<br/>",
    };
    const detailBytes = await (await detailResponse()).arrayBuffer();
    const documentRequests: string[] = [];
    let listingRead = false;
    const adapter = createAtFindokAdapter({
      now: () => new Date("2026-08-12T00:00:00Z"),
      request: async (url) => {
        if (!listingRead) {
          listingRead = true;
          return readOfResponse(manifestResponse([poison, MANIFEST_ITEM]));
        }
        documentRequests.push(String(url));
        return readOfResponse(new Response(detailBytes));
      },
      sleep: async () => {},
    });
    const page = (await adapter.fetchPage(null, {})).unwrap();
    expect(page.itemBuildFailures).toEqual([
      { kind: ITEM_BUILD_FAILURE_KIND.REFUSED_TYPED, reference: poisonId },
    ]);
    expect(
      page.decisions.filter(({ isListingOnly }) => !isListingOnly),
    ).toHaveLength(1);
    const quarantine = page.decisions.find(
      ({ sourceDocumentId }) => sourceDocumentId === poisonId,
    );
    expect(quarantine?.isListingOnly).toBe(true);
    expect(quarantine?.textFields.summary.type).toBe("absent");
    expect(
      decodeSourceRawEnvelope(quarantine?.sourceRaw ?? "")?.["listing"],
    ).toContain('"titel":"<br/>"');
    expect(documentRequests).toEqual([
      `https://findok.bmf.gv.at/findok/iwg/${MANIFEST_ITEM.pathZip}`,
    ]);
    expect(page.nextCursor).not.toBeNull();
    expect(page.nextCursor).toContain("verify");
  });
  it("replay rejects a manifest title even when the archive states a valid subject", async () => {
    const manifest = parseFindokManifest(
      "bfg",
      JSON.stringify({
        generierungsdatum: "07.08.2026 06:16",
        data: [{ ...MANIFEST_ITEM, titel: "<br/>" }],
      }),
    );
    const item = manifest.items.at(0);
    if (item === undefined) {
      panic("The manifest fixture must contain a row");
    }
    const documentXml = await xmlFixture();
    const decision = assembleAtFindokDecision(
      { collection: "bfg", item },
      { documentXml },
    );
    expect(decision.plainTextOutcome.type).toBe("item_build_failed");
    expect(decision.isListingOnly).toBe(true);
    expect(
      Bun.deepEquals(decision.metadata["sourceAttribution"], LISTING_CREDIT),
    ).toBe(true);
    expect(decision.sourceDocumentId).toBe(DOCUMENT_ID);
    expect(
      decodeSourceRawEnvelope(decision.sourceRaw ?? "")?.["document-xml"],
    ).toBe(documentXml);
  });
  it("keeps every distinct subject and reference in publisher order", async () => {
    const { items } = parseFindokManifest(
      "bfg",
      JSON.stringify({
        generierungsdatum: "07.08.2026 06:16",
        data: [MANIFEST_ITEM],
      }),
    );
    const item = items.at(0);
    if (item === undefined) {
      panic("The manifest fixture must contain a row");
    }
    const xml = await xmlFixture();
    for (const references of [
      ["A", "B", "A"],
      ["β", "§ 12", "β"],
    ]) {
      const fields = references
        .map((value) => `<vgesamt_erf>${value}</vgesamt_erf>`)
        .join("");
      const documentXml = xml.replace(
        "</Grundk>",
        () =>
          `<fachaus_erf_sub><fachaus_erf>Δ</fachaus_erf></fachaus_erf_sub><vgesamt_erf_sub>${fields}</vgesamt_erf_sub></Grundk>`,
      );
      const headnoteXml =
        "<Segmente><Segment><Grundk><behoerde>BFG</behoerde><doktyptxt>Rechtssatz</doktyptxt><gz>RV/7500368/2026</gz><stammnr>152257</stammnr><gid>H3</gid><appdat>14.07.2026</appdat><appdatbis>31.12.2026</appdatbis><fachaus_erf>Ω</fachaus_erf><vgesamt_erf>Γ</vgesamt_erf></Grundk><Segk><ngesamt>§ 9</ngesamt><txtascii>Ω</txtascii></Segk></Segment></Segmente>";
      const payload = { collection: "bfg", item } as const;
      const decision = assembleAtFindokDecision(payload, {
        documentXml,
        headnoteXml,
      });
      expect(
        Bun.deepEquals(decision.metadata["references"], [
          ...new Set(references),
        ]),
      ).toBe(true);
      expect(decision.metadata).toMatchObject({
        keywords: ["Verwaltungsstrafsachen Wien", "Δ"],
        headnoteKeywords: ["Ω"],
        headnoteReferences: ["Γ"],
        fiscalFields: {
          decision: {
            origin: "decision",
            groups: {
              type: "present",
              values: [
                {
                  envelope: {
                    gz: {
                      type: "present",
                      values: [{ text: "RV/7500368/2026" }],
                    },
                  },
                  references: {
                    type: "present",
                    values: references.map((text) => ({
                      reference: {
                        type: "present",
                        text,
                        resolution: {
                          type: "unresolved",
                          jurisdiction: "AUT",
                          reason: "no_profile",
                        },
                      },
                      source: { type: "missing" },
                    })),
                  },
                },
              ],
            },
          },
          headnote: {
            origin: "headnote",
            groups: {
              type: "present",
              values: [
                {
                  envelope: {
                    behoerde: { values: [{ text: "BFG" }] },
                    doktyptxt: { values: [{ text: "Rechtssatz" }] },
                    gz: { values: [{ text: "RV/7500368/2026" }] },
                    stammnr: { values: [{ text: "152257" }] },
                    gid: { values: [{ text: "H3" }] },
                    appdat: { values: [{ text: "14.07.2026" }] },
                    appdatbis: { values: [{ text: "31.12.2026" }] },
                  },
                },
              ],
            },
            segments: {
              type: "present",
              values: [
                {
                  statutes: {
                    type: "present",
                    values: [
                      {
                        type: "present",
                        text: "§ 9",
                        resolution: {
                          type: "unresolved",
                          jurisdiction: "AUT",
                          reason: "no_profile",
                        },
                      },
                    ],
                  },
                },
              ],
            },
          },
        },
      });
      for (const [partialXml, type] of [
        ["<root/>", "empty"],
        ["<Segmente>", "invalid"],
      ] as const) {
        const partial = assembleAtFindokDecision(payload, {
          documentXml: partialXml,
          headnoteXml,
        });
        expect(partial.isListingOnly).toBe(true);
        expect(partial.metadata).toMatchObject({
          headnoteKeywords: ["Ω"],
          headnoteReferences: ["Γ"],
          fiscalFields: {
            decision: { type },
            headnote: { type: "present", origin: "headnote" },
          },
        });
        expect(
          decodeSourceRawEnvelope(partial.sourceRaw ?? "")?.["headnote-xml"],
        ).toBe(headnoteXml);
        const reverse = assembleAtFindokDecision(payload, {
          documentXml,
          headnoteXml: partialXml,
        });
        expect(reverse.metadata).toMatchObject({
          fiscalFields: { decision: { type: "present" }, headnote: { type } },
        });
      }
      expect(
        assembleAtFindokDecision(payload, { documentXml }).metadata,
      ).toMatchObject({
        fiscalFields: { headnote: { type: "missing" } },
      });
      expect(
        decodeSourceRawEnvelope(decision.sourceRaw ?? "")?.["document-xml"],
      ).toBe(documentXml);
    }
  });

  for (const fixture of [
    { name: "HTML challenge", body: "<html><form><input></form></html>" },
    { name: "empty JSON", body: "{}" },
    { name: "missing timestamp", body: '{"data":[]}' },
    { name: "truncated manifest", body: '{"data":[' },
    { name: "empty manifest bytes", body: "" },
  ]) {
    it(`rejects a 200 ${fixture.name} before advancing the listing`, async () => {
      const adapter = createAtFindokAdapter({
        now: () => new Date("2026-08-12T00:00:00Z"),
        request: async () => readOfResponse(new Response(fixture.body)),
        sleep: async () => {},
      });
      const result = await adapter.fetchPage(null, {});
      expect(result.isErr()).toBe(true);
      if (result.isErr()) {
        expect(result.error).toBeInstanceOf(PublisherPageError);
      }
    });
  }
  it("accepts a small manifest with its required envelope and no active rows", async () => {
    const adapter = createAtFindokAdapter({
      now: () => new Date("2026-08-12T00:00:00Z"),
      request: async () => readOfResponse(manifestResponse([])),
      sleep: async () => {},
    });
    const page = (await adapter.fetchPage(null, {})).unwrap();
    expect(page.decisions).toEqual([]);
    expect(page.nextCursor).not.toBeNull();
  });

  it.each([
    ["challenge header", { "cf-mitigated": "challenge" }],
    ["Retry-After", { "retry-after": "120" }],
  ] as const)(
    "classifies corrupt gzip with %s as a refusal",
    async (_label, headers) => {
      let requests = 0;
      const adapter = createAtFindokAdapter({
        request: async () => {
          requests++;
          return readOfResponse(
            new Response(new Uint8Array([0x1f, 0x8b, 0]), {
              headers: {
                "content-type": "application/gzip",
                ...headers,
              },
            }),
          );
        },
      });
      const result = await adapter.fetchPage(null, {});
      expect(result.isErr() && result.error).toMatchObject({
        classification: "refusal",
        refusalScope: "source",
        responseStatus: 200,
      });
      const deadline = await readPublisherCooldown("findok-bmf");
      expect(deadline).not.toBeNull();
      if ("retry-after" in headers && deadline !== null) {
        expect(result.isErr() && result.error).toMatchObject({
          retryAfter: "120",
          cooldownUntil: new Date(deadline).toISOString(),
        });
      }
      expect(requests).toBe(1);
    },
  );

  it("accepts a populated valid gzip manifest with Retry-After", async () => {
    const archive = await detailResponse();
    let attempts = 0;
    const adapter = createAtFindokAdapter({
      now: () => new Date("2026-08-12T00:00:00Z"),
      request: async () => {
        if (++attempts === 1) {
          const response = manifestResponse();
          response.headers.set("Retry-After", "30");
          return readOfResponse(response);
        }
        return readOfResponse(archive);
      },
      sleep: async () => {},
    });
    const page = (await adapter.fetchPage(null, {})).unwrap();
    expect(page.decisions.at(0)).toMatchObject({
      sourceDocumentId: DOCUMENT_ID,
    });
    expect(page.decisions.at(0)?.isListingOnly).not.toBe(true);
    expect(attempts).toBe(2);
  });

  it("holds an inactive-only manifest that carries Retry-After", async () => {
    let attempts = 0;
    const adapter = createAtFindokAdapter({
      now: () => new Date("2026-08-12T00:00:00Z"),
      request: async () => {
        attempts++;
        const response = manifestResponse([{ gueltig: false }]);
        response.headers.set("Retry-After", "30");
        return readOfResponse(response);
      },
      sleep: async () => {},
    });

    const page = await adapter.fetchPage(null, {});

    expect(page.isErr() && page.error).toMatchObject({
      stopKind: "publisher_refusal",
      retryAfter: "30",
    });
    expect(attempts).toBe(1);
  });

  it("uses the first nonblank official values for full and metadata-only decisions", () => {
    const item =
      parseFindokManifest(
        "bfg",
        JSON.stringify({
          generierungsdatum: "07.08.2026 06:16",
          data: [MANIFEST_ITEM],
        }),
      ).items.at(0) ?? panic("Missing fiscal listing fixture");
    const envelope = (value: string, ecliValue = value) =>
      `<Grundk><stammnr>152257</stammnr><betreff>${value}</betreff><ecli>${ecliValue}</ecli><gid>${value}</gid><appdatbis>${value}</appdatbis><av_veroeffentlicht>${value}</av_veroeffentlicht><erstfass>${value}</erstfass><fsgnr>${value}</fsgnr><lastchangedat>${value}</lastchangedat><vadat>${value}</vadat><uebersex_net>${value}</uebersex_net></Grundk>`;
    const validEcli = "ECLI:AT:BFG:2026:RV.7500368.2026";
    for (const text of [
      "",
      "<Segk><txt><![CDATA[<body><p>Fiscal decision.</p></body>]]></txt></Segk>",
    ]) {
      const documentXml = `<Segmente><Segment>${envelope(" ")}${envelope("A", validEcli)}${envelope("B", validEcli)}${text}</Segment></Segmente>`;
      const decision = assembleAtFindokDecision(
        { collection: "bfg", item },
        { documentXml },
      );
      expect(decision.isListingOnly === true).toBe(text === "");
      expect(decision).toMatchObject({
        ecli: validEcli,
        textFields: { summary: { type: "present", text: "A" } },
        metadata: {
          ecli: validEcli,
          findokGid: "A",
          validUntil: "A",
          officiallyPublished: "A",
          originalCaseNumber: "A",
          versionNumber: "A",
          modified: "A",
          published: "A",
          fiscalFields: {
            decision: {
              groups: {
                values: [
                  { headings: { type: "blank" } },
                  { headings: { values: [{ text: "A" }] } },
                  { headings: { values: [{ text: "B" }] } },
                ],
              },
            },
          },
        },
      });
    }
  });

  const fetchArchive = async ({
    xml,
    headnote,
    unreadable,
  }: {
    xml: string | Uint8Array | undefined;
    headnote: string | Uint8Array | undefined;
    unreadable?: "decision" | "headnote";
  }) => {
    const zip = new ZipArchive();
    if (xml !== undefined) {
      zip.set("Gesamt/152257.Entscheidungstext.xml", xml);
    }
    if (headnote !== undefined) {
      zip.set("Gesamt/152257.Rechtssaetze.xml", headnote);
    }
    const bytes = await zip.generate({ compression: "store" });
    if (unreadable) {
      // Stored members are uncompressed. Alter one payload byte, keeping
      // the directory and the other member's checksum intact.
      const content = unreadable === "decision" ? xml : headnote;
      const offset = Buffer.from(bytes).indexOf(
        content ?? panic("Missing member"),
      );
      if (offset === -1) {
        return panic("Missing stored payload");
      }
      bytes[offset] = 0;
    }
    let requests = 0;
    const adapter = createAtFindokAdapter({
      now: () => new Date("2026-08-12T00:00:00Z"),
      request: async () =>
        readOfResponse(
          ++requests === 1 ? manifestResponse() : new Response(bytes),
        ),
      sleep: async () => {},
    });
    const page = (await adapter.fetchPage(null, {})).unwrap();
    expect(page.orderedDocumentHold).toBeUndefined();
    const decision = page.decisions.at(0) ?? panic("Missing fiscal decision");
    return { decision, adapter };
  };

  it("retains an undecodable member when there is no sibling", async () => {
    const bytes = Uint8Array.of(0xff, 0xfe);
    const { decision } = await fetchArchive({
      xml: bytes,
      headnote: undefined,
    });
    expect(decision.metadata).toMatchObject({
      fiscalFields: {
        decision: { type: "invalid", reason: "invalid-utf8" },
        headnote: { type: "missing" },
      },
    });
    const parts =
      decodeSourceRawEnvelope(decision.sourceRaw ?? "") ??
      panic("Missing raw envelope");
    const detail =
      parts[FINDOK_MEMBER_FAILURE_PART.decision] ??
      panic("Missing decode outcome");
    expect(JSON.parse(detail)).toMatchObject({
      encoding: "base64",
      bytes: Buffer.from(bytes).toString("base64"),
    });
  });

  it.each(["decision", "headnote"] as const)(
    "preserves malformed UTF-8 bytes from the %s member",
    async (origin) => {
      const invalid = Uint8Array.of(60, 120, 62, 195, 40, 60, 47, 120, 62);
      const { decision, adapter } = await fetchArchive({
        xml:
          origin === "decision"
            ? invalid
            : "<Segmente><Grundk><stammnr>152257</stammnr></Grundk><Segk><txt>&lt;p&gt;Decision&lt;/p&gt;</txt></Segk></Segmente>",
        headnote:
          origin === "headnote"
            ? invalid
            : "<Segmente><Grundk><stammnr>152257</stammnr></Grundk><Segk><txtascii>Sentence</txtascii></Segk></Segmente>",
      });
      const parts =
        decodeSourceRawEnvelope(decision.sourceRaw ?? "") ??
        panic("Missing raw envelope");
      const failure =
        parts[FINDOK_MEMBER_FAILURE_PART[origin]] ??
        panic("Missing byte evidence");
      expect(JSON.parse(failure)).toEqual({
        type: "invalid",
        reason: "invalid-utf8",
        encoding: "base64",
        bytes: Buffer.from(invalid).toString("base64"),
      });
      expect(decision.sourceRaw).not.toContain("\uFFFD");
      expect(decision.metadata).toMatchObject({
        fiscalFields: { [origin]: { type: "invalid", reason: "invalid-utf8" } },
      });
      if (origin === "decision") {
        expect(decision.textFields.legalSentence).toMatchObject({
          type: "present",
          text: "Sentence",
        });
      } else {
        expect(decision.fulltext).toBe("Decision");
      }
      const rebuilt = await reconciliationOf(adapter).buildDecision({
        collection: "bfg",
        item: MANIFEST_ITEM,
      });
      expect(rebuilt).toEqual({ type: "built", decision });
    },
  );

  it.each(["decision", "headnote"] as const)(
    "isolates an unreadable %s ZIP member",
    async (unreadable) => {
      const xml =
        "<Segmente><Grundk><stammnr>152257</stammnr></Grundk><Segk><txt>&lt;p&gt;Decision paragraph.&lt;/p&gt;</txt></Segk></Segmente>";
      const headnote =
        "<Segmente><Grundk><stammnr>152257</stammnr></Grundk><Segk><txtascii>Sentence</txtascii></Segk></Segmente>";
      const { decision, adapter } = await fetchArchive({
        xml,
        headnote,
        unreadable,
      });
      const absent = await fetchArchive({
        xml: unreadable === "decision" ? undefined : xml,
        headnote: unreadable === "headnote" ? undefined : headnote,
      });
      const parts =
        decodeSourceRawEnvelope(decision.sourceRaw ?? "") ??
        panic("Missing fiscal raw");
      const failure =
        parts[FINDOK_MEMBER_FAILURE_PART[unreadable]] ??
        panic("Missing read outcome");
      expect(JSON.parse(failure)).toMatchObject({
        type: "invalid",
        reason: "archive-read-failed",
        archiveHash: expect.stringMatching(/^[a-f0-9]{64}$/u),
      });
      expect(decision.sourceRaw).not.toBe(absent.decision.sourceRaw);
      expect(decision.rawHash).not.toBe(absent.decision.rawHash);
      expect(decision.metadata).toMatchObject({
        fiscalFields: {
          [unreadable]: { type: "invalid", reason: "archive-read-failed" },
        },
      });
      if (unreadable === "headnote") {
        expect(decision.fulltext).toBe("Decision paragraph.");
        expect(decision.textFields.legalSentence).toMatchObject({
          type: "absent",
          reason: "parse_failed",
        });
      } else {
        expect(decision.textFields.legalSentence).toMatchObject({
          type: "present",
          text: "Sentence",
        });
        expect(decision.isListingOnly).toBe(true);
      }
      const rebuilt = await reconciliationOf(adapter).buildDecision({
        collection: "bfg",
        item: MANIFEST_ITEM,
      });
      expect(rebuilt).toEqual({ type: "built", decision });
    },
  );

  it("keeps manifest keys distinct from XML paths in the drift inventory", async () => {
    const xml =
      "<Segmente><extension><gz>extension value</gz></extension></Segmente>";
    const { adapter } = await fetchArchive({ xml, headnote: xml });
    const path = "xml/Segmente/extension/gz";
    const names = await adapter.sourceFields.listSourceFields({
      listing: JSON.stringify({
        gz: "manifest docket",
        [path]: "manifest extension",
      }),
      "document-xml": xml,
      "headnote-xml": xml,
    });
    for (const key of ["gz", path, `listing/${path}`, `headnote/${path}`]) {
      expect(names).toContain(key);
    }
  });

  it("preserves publisher extensions and attributes through fetch and reconciliation", async () => {
    const member = (body: string) =>
      `<Segmente><Grundk><extra>X</extra><vgesamt_erf_sub><vgesamt_erf id="42">R</vgesamt_erf><vgesamt_erf id="43">S</vgesamt_erf></vgesamt_erf_sub><extra/><stammnr>152257</stammnr></Grundk><Segk><newField>Y</newField>${body}</Segk></Segmente>`;
    const { decision, adapter } = await fetchArchive({
      xml: member(
        '<txt lang="de">&lt;body&gt;&lt;p&gt;Decision paragraph.&lt;/p&gt;&lt;/body&gt;</txt>',
      ),
      headnote: member('<txtascii lang="de">Sentence</txtascii>'),
    });
    const fiscal = (field: string) => ({
      type: "present",
      occurrences: [
        { name: "Segmente", parent: null },
        { name: "Grundk", parent: 0 },
        {
          name: "extra",
          ordinal: 1,
          parent: 1,
          text: { type: "present", runs: [{ value: "X" }] },
        },
        { name: "vgesamt_erf_sub", parent: 1 },
        ...["42", "43"].map((value, index) => ({
          name: "vgesamt_erf",
          ordinal: index + 1,
          parent: 3,
          attributes: [{ name: "id", value }],
          text: { runs: [{ value: index === 0 ? "R" : "S" }] },
        })),
        { name: "extra", ordinal: 2, parent: 1, text: { type: "blank" } },
        {
          name: "stammnr",
          ordinal: 1,
          parent: 1,
          text: { type: "present", runs: [{ value: "152257" }] },
        },
        { name: "Segk", parent: 0 },
        { name: "newField", parent: 8, text: { runs: [{ value: "Y" }] } },
        { name: field, parent: 8, attributes: [{ name: "lang", value: "de" }] },
      ],
    });
    expect(decision).toMatchObject({
      fulltext: "Decision paragraph.",
      textFields: { legalSentence: { type: "present", text: "Sentence" } },
      metadata: {
        references: ["R", "S"],
        fiscalFields: { decision: fiscal("txt"), headnote: fiscal("txtascii") },
      },
    });
    const parts =
      decodeSourceRawEnvelope(decision.sourceRaw ?? "") ??
      panic("Missing fiscal envelope");
    const names = await adapter.sourceFields.listSourceFields(parts);
    for (const prefix of ["", "headnote/"]) {
      expect(names).toContain(`${prefix}Grundk/extra`);
      expect(names).toContain(`${prefix}Grundk/vgesamt_erf/@id`);
      expect(names).toContain(`${prefix}Segk/newField`);
    }
    expect(names).toContain("Segk/txt/@lang");
    expect(names).toContain("headnote/Segk/txtascii/@lang");
    const rebuilt = await reconciliationOf(adapter).buildDecision({
      collection: "bfg",
      item: MANIFEST_ITEM,
    });
    expect(rebuilt).toEqual({ type: "built", decision });
  });

  it(
    "Findok occurrence inventory round-trips mixed publisher trees across both reads",
    async () => {
      const attribute = fc.constantFrom(
        "",
        ' id="42"',
        ' lang="de" label="A&amp;B"',
      );
      const text = fc.constantFrom("", " ", "Ω", "A&amp;B");
      const layer = fc.record({
        name: fc.constantFrom(
          "extra",
          "code",
          "matbez_erf_sub",
          "vgesamt_erf_sub",
          "Grundk",
          "Segment",
          "Segk",
          "container",
        ),
        attribute,
        before: text,
        after: text,
      });
      await assertProperty(
        "Findok occurrence inventory round-trips mixed publisher trees across both reads",
        fc.property(
          fc.array(layer, { maxLength: 5 }),
          fc.tuple(
            attribute,
            attribute,
            attribute,
            attribute,
            attribute,
            attribute,
          ),
          text,
          async (layers, attrs, value) => {
            let nested = `<code${attrs[0]}>${value}</code>`;
            for (const node of layers) {
              const idTag =
                node.name === "Grundk" || node.name === "Segk"
                  ? "<stammnr>152257</stammnr>"
                  : "";
              nested = `<${node.name}${node.attribute}>${idTag}${node.before}${nested}${node.after}</${node.name}>`;
            }
            const xml = `<Segmente${attrs[1]}><Grundk><stammnr>152257</stammnr></Grundk><Grundk${attrs[2]}><stammnr>152257</stammnr><extra xmlns="urn:one" xmlns:q="urn:two"><q:code>Ω</q:code>${nested}<q:code xmlns:q="urn:three">three</q:code><q:code>two</q:code></extra><matbez_erf_sub></matbez_erf_sub><vgesamt_erf_sub${attrs[3]}><vgesamt_erf${attrs[4]}>R</vgesamt_erf></vgesamt_erf_sub></Grundk><Segk><stammnr>152257</stammnr><txt${attrs[5]}>&lt;p&gt;Decision paragraph.&lt;/p&gt;</txt><txtascii>Sentence</txtascii></Segk></Segmente>`;
            const inventory = listFindokDocumentFields(xml);
            if (inventory.type !== "present") {
              panic("Missing occurrence inventory");
            }
            expect(
              serializeOccurrences(inventory.occurrences, inventory.namespaces),
            ).toBe(xml);
            expect(
              inventory.occurrences.map((_, index) =>
                findokOccurrencePath(inventory.occurrences, index),
              ),
            ).toContain("Segmente/Grundk[2]/vgesamt_erf_sub[1]/vgesamt_erf[1]");
            const headnote = xml
              .replace("urn:one", "urn:headnote")
              .replace("Decision paragraph.", "Separate note.");
            const { decision, adapter } = await fetchArchive({ xml, headnote });
            const stored = v.parse(
              v.object({
                decision: storedMemberSchema,
                headnote: storedMemberSchema,
              }),
              decision.metadata["fiscalFields"],
            );
            expect(fromStored(stored.decision)).toBe(xml);
            expect(fromStored(stored.headnote)).toBe(headnote);
            expect(
              Buffer.byteLength(JSON.stringify(decision.metadata)),
            ).toBeLessThanOrEqual(
              FINDOK_MEMBER_FACTOR *
                (Buffer.byteLength(xml) + Buffer.byteLength(headnote)),
            );
            expect(decision.fulltext).toBe("Decision paragraph.");
            expect(decision.metadata).toMatchObject({ references: ["R"] });
            const parts =
              decodeSourceRawEnvelope(decision.sourceRaw ?? "") ??
              panic("Missing source XML");
            expect(parts["document-xml"]).toBe(xml);
            expect(parts["headnote-xml"]).toBe(headnote);
            const rebuilt = await reconciliationOf(adapter).buildDecision({
              collection: "bfg",
              item: MANIFEST_ITEM,
            });
            expect(rebuilt).toEqual({ type: "built", decision });
          },
        ),
      );
    },
    propertyTestTimeout(60_000),
  );

  it.each(["decision", "headnote"] as const)(
    "isolates an over-budget %s member",
    async (origin) => {
      const overBudget = `<Segmente>${"<x/>".repeat(256)}</Segmente>`;
      const { decision, adapter } = await fetchArchive({
        xml:
          origin === "decision"
            ? overBudget
            : "<Segmente><Grundk><stammnr>152257</stammnr></Grundk><Segk><txt>&lt;p&gt;Decision&lt;/p&gt;</txt></Segk></Segmente>",
        headnote:
          origin === "headnote"
            ? overBudget
            : "<Segmente><Grundk><stammnr>152257</stammnr></Grundk><Segk><txtascii>Sentence</txtascii></Segk></Segmente>",
      });
      expect(decision.metadata).toMatchObject({
        fiscalFields: { [origin]: { type: "invalid", reason: "over-budget" } },
      });
      if (origin === "decision") {
        expect(decision.textFields.legalSentence).toMatchObject({
          type: "present",
          text: "Sentence",
        });
      } else {
        expect(decision.fulltext).toBe("Decision");
      }
      const rebuilt = await reconciliationOf(adapter).buildDecision({
        collection: "bfg",
        item: MANIFEST_ITEM,
      });
      expect(rebuilt).toEqual({ type: "built", decision });
    },
  );

  it("keeps a readable headnote when a failing decision uses its full ZIP allowance", async () => {
    const { decision } = await fetchArchive({
      xml: "x".repeat(12 * 1024 * 1024),
      headnote:
        "<Segmente><Grundk><stammnr>152257</stammnr></Grundk><Segk><txtascii>Sentence</txtascii></Segk></Segmente>",
      unreadable: "decision",
    });
    expect(decision.textFields.legalSentence).toMatchObject({
      type: "present",
      text: "Sentence",
    });
    expect(decision.metadata).toMatchObject({
      fiscalFields: {
        decision: { type: "invalid", reason: "archive-read-failed" },
        headnote: { type: "present" },
      },
    });
  });

  it(
    "Findok bounds stored metadata after projecting empty groups",
    async () => {
      const check = async (count: number) => {
        const xml = `<Segmente><Grundk><stammnr>152257</stammnr></Grundk>${"<Segk/>".repeat(count)}</Segmente>`;
        const headnote =
          "<Segmente><Grundk><stammnr>152257</stammnr></Grundk><Segk><txtascii>Sentence</txtascii></Segk></Segmente>";
        const { decision } = await fetchArchive({ xml, headnote });
        expect(
          Buffer.byteLength(JSON.stringify(decision.metadata)),
        ).toBeLessThanOrEqual(
          FINDOK_MEMBER_FACTOR *
            (Buffer.byteLength(xml) + Buffer.byteLength(headnote)),
        );
        expect(decision.textFields.legalSentence).toMatchObject({
          type: "present",
          text: "Sentence",
        });
        if (count === 100) {
          expect(decision.metadata).toMatchObject({
            fiscalFields: {
              decision: { type: "invalid", reason: "over-budget" },
            },
          });
        }
      };
      await check(100);
      await assertProperty(
        "Findok bounds stored metadata after projecting empty groups",
        fc.property(fc.integer({ min: 1, max: 128 }), check),
      );
    },
    propertyTestTimeout(60_000),
  );

  const metadataXml =
    "<Segmente><Segment><Grundk><stammnr>152257</stammnr><betreff>Fiscal subject</betreff><ecli>ECLI:AT:BFG:2026:RV.7500368.2026</ecli><gid>V42</gid><appdatbis>31.12.2026</appdatbis><fachaus_erf>Ω</fachaus_erf><vgesamt_erf>R</vgesamt_erf></Grundk></Segment></Segmente>";
  const sentenceXml =
    "<Segmente><Segment><Grundk><stammnr>152257</stammnr><fachaus_erf>Ω</fachaus_erf></Grundk><Segk><txtascii>Γ</txtascii></Segk></Segment></Segmente>";
  it.each([
    {
      xml: undefined,
      headnote: "<root/>",
      decisionState: "missing",
      headnoteState: "empty",
    },
    {
      xml: "<S",
      headnote: sentenceXml,
      decisionState: "invalid",
      headnoteState: "present",
      failure: "too-small",
    },
    {
      xml: "<Segmente><Grundk>",
      headnote: sentenceXml,
      decisionState: "invalid",
      headnoteState: "present",
      failure: "invalid-syntax",
    },
    {
      xml: "<root/>",
      headnote: undefined,
      decisionState: "empty",
      headnoteState: "missing",
    },
    {
      xml: "<other><Grundk/></other>",
      headnote: sentenceXml,
      decisionState: "present",
      headnoteState: "present",
    },
    {
      xml: "<Segmente></Grundk>",
      headnote: sentenceXml,
      decisionState: "invalid",
      headnoteState: "present",
      failure: "invalid-syntax",
    },
    {
      xml: "<root/>",
      headnote: sentenceXml,
      decisionState: "empty",
      headnoteState: "present",
    },
    {
      xml: undefined,
      headnote: sentenceXml,
      decisionState: "missing",
      headnoteState: "present",
    },
    {
      xml: metadataXml,
      headnote: undefined,
      decisionState: "present",
      headnoteState: "missing",
    },
    {
      xml: metadataXml,
      headnote: "<broken>",
      decisionState: "present",
      headnoteState: "invalid",
    },
  ])(
    "keeps partial archive through fetch and reconciliation %# ($decisionState, $headnoteState)",
    async (fixture) => {
      const { xml, headnote, decisionState, headnoteState } = fixture;
      const { decision, adapter } = await fetchArchive({ xml, headnote });
      expect(decision).toMatchObject({
        isListingOnly: true,
        metadata: {
          detailStatus: "detail-partial",
          fiscalFields: {
            decision: { type: decisionState },
            headnote: { type: headnoteState },
            textFailure: xml === undefined ? "not_published" : "parse_failed",
          },
        },
      });
      if ("failure" in fixture) {
        expect(decision.metadata).toMatchObject({
          fiscalFields: {
            decision: { type: "invalid", reason: fixture.failure },
          },
        });
      }
      if (xml === metadataXml) {
        expect(decision).toMatchObject({
          ecli: "ECLI:AT:BFG:2026:RV.7500368.2026",
          textFields: { summary: { type: "present", text: "Fiscal subject" } },
          metadata: {
            ecli: "ECLI:AT:BFG:2026:RV.7500368.2026",
            findokGid: "V42",
            validUntil: "31.12.2026",
          },
        });
        expect(decision.metadata).toMatchObject({
          keywords: ["Ω"],
          references: ["R"],
          fiscalFields: {
            decision: {
              groups: {
                values: [
                  {
                    terms: { values: [{ text: "Ω" }] },
                    references: { values: [{ reference: { text: "R" } }] },
                  },
                ],
              },
            },
          },
        });
      } else if (headnote === sentenceXml) {
        expect(decision.metadata).toMatchObject({ headnoteKeywords: ["Ω"] });
      }
      const parts = decodeSourceRawEnvelope(decision.sourceRaw ?? "");
      expect(parts?.["document-xml"]).toBe(xml);
      expect(parts?.["headnote-xml"]).toBe(headnote);
      const reconciliation = reconciliationOf(adapter);
      const rebuilt = await reconciliation.buildDecision({
        collection: "bfg",
        item: MANIFEST_ITEM,
      });
      expect(rebuilt).toEqual({ type: "built", decision });
    },
  );

  it.each([
    {
      reason: "over-budget",
      xml: `<Segmente>${"<x/>".repeat(256)}</Segmente>`,
    },
    { reason: "invalid-syntax", xml: "<Segmente><Segment></Segmente>" },
    { reason: "too-small", xml: "<S" },
    { reason: "doctype-not-allowed", xml: "<!DOCTYPE Segmente><Segmente/>" },
  ] as const)(
    "retains $reason evidence without a readable sibling",
    async ({ xml, reason }) => {
      for (const placement of ["decision", "headnote", "both"] as const) {
        const documentXml = placement === "headnote" ? undefined : xml;
        const headnote =
          placement === "decision" ? undefined : xml.replaceAll("<x/>", "<y/>");
        const { decision, adapter } = await fetchArchive({
          xml: documentXml,
          headnote,
        });
        const invalid = { type: "invalid", reason };
        expect(decision).toMatchObject({
          isListingOnly: true,
          metadata: {
            detailStatus: "detail-partial",
            fiscalFields: {
              decision:
                documentXml === undefined ? { type: "missing" } : invalid,
              headnote: headnote === undefined ? { type: "missing" } : invalid,
            },
          },
        });
        const parts =
          decodeSourceRawEnvelope(decision.sourceRaw ?? "") ??
          panic("Missing fiscal evidence");
        expect(parts["document-xml"]).toBe(documentXml);
        expect(parts["headnote-xml"]).toBe(headnote);
        expect(
          await reconciliationOf(adapter).buildDecision({
            collection: "bfg",
            item: MANIFEST_ITEM,
          }),
        ).toEqual({ type: "built", decision });
      }
    },
  );

  it("holds an archive without either XML member and records Retry-After", async () => {
    const zip = new ZipArchive();
    zip.set("Gesamt/152257.attachment.txt", "other");
    const artifact = await zip.generate({ compression: "store" });
    let requests = 0;
    const adapter = createAtFindokAdapter({
      now: () => new Date("2026-08-12T00:00:00Z"),
      request: async () =>
        readOfResponse(
          ++requests === 1
            ? manifestResponse()
            : new Response(artifact, { headers: { "Retry-After": "120" } }),
        ),
      sleep: async () => {},
    });
    const page = (await adapter.fetchPage(null, {})).unwrap();
    const cooldown = await readPublisherCooldown("findok-bmf");
    if (cooldown === null) {
      expect.unreachable("Expected the archive's publisher cooldown");
    }
    expect(requests).toBe(2);
    expect(page.decisions).toEqual([]);
    expect(page.orderedDocumentHold).toMatchObject({
      state: {
        documentId: DOCUMENT_ID,
        marker: {
          stopKind: "publisher_refusal",
          retryAfter: "120",
          cooldownUntil: new Date(cooldown).toISOString(),
        },
      },
    });
  });

  it("holds an unavailable HTTP detail for ordered recovery", async () => {
    const responses: Response[] = [
      manifestResponse(),
      new Response(null, { status: 503 }),
    ];
    const adapter = createAtFindokAdapter({
      now: () => new Date("2026-08-12T00:00:00Z"),
      request: async () =>
        readOfResponse(
          responses.shift() ?? new Response(null, { status: 500 }),
        ),
      sleep: async () => {},
    });
    const page = (await adapter.fetchPage(null, {})).unwrap();
    expect(page.decisions).toEqual([]);
    expect(typeof page.nextCursor).toBe("string");
    expect(page.unreadItemsHoldCursor).toEqual(page.nextCursor ?? undefined);
    expect(page.orderedDocumentHold).toMatchObject({
      listing: { sourceDocumentId: DOCUMENT_ID, isListingOnly: true },
      state: { documentId: DOCUMENT_ID, marker: { status: 503 } },
    });
  });

  it("walks the UFS to BFG successor chain in lexical order", () => {
    expect(atFindokNextSlice("2012-ufs")).toBe("2013-ufs");
    expect(atFindokNextSlice("2013-ufs")).toBe("2014-bfg");
    expect(atFindokPreviousSlice("2014-bfg")).toBe("2013-ufs");
    expect(atFindokPreviousSlice("2003-ufs")).toBeNull();
  });

  it("adopts the manifest UUID and parses the listed ZIP artifact", async () => {
    const urls: string[] = [];
    const responses = [manifestResponse(), await detailResponse()];
    const adapter = createAtFindokAdapter({
      now: () => new Date("2026-08-12T00:00:00Z"),
      request: async (url) => {
        urls.push(String(url));
        const response = responses.shift();
        if (response === undefined) {
          throw new Error(`Unexpected Findok request: ${String(url)}`);
        }
        return readOfResponse(response);
      },
      sleep: async () => {},
    });

    const first = await adapter.fetchPage(null, {});
    expect(first.isOk()).toBe(true);
    const page = first.unwrap();
    expect(page.decisions.at(0)).toMatchObject({
      sourceDocumentId: DOCUMENT_ID,
      caseNumber: "RV/7500368/2026",
      ecli: "ECLI:AT:BFG:2026:RV.7500368.2026",
      court: "BFG",
      country: "AUT",
      language: "de",
      decisionDate: "2026-07-14",
    });
    expect(page.decisions.at(0)?.sourceRaw).toContain("<Segmente>");
    expect(urls).toEqual([
      "https://findok.bmf.gv.at/findok/iwg/bestandsliste-bfg.gz",
      "https://findok.bmf.gv.at/findok/iwg/152/152257/152257.zip",
    ]);

    const verified = await adapter.fetchPage(page.nextCursor, {});
    expect(verified.unwrap().decisions).toEqual([]);
    expect(verified.unwrap().publisherRequest).toBe(PUBLISHER_REQUEST.NONE);
  });

  it("does not report a cached empty manifest as a publisher answer", async () => {
    let requests = 0;
    const adapter = createAtFindokAdapter({
      now: () => new Date("2026-08-12T00:00:00Z"),
      request: async () => {
        requests += 1;
        return readOfResponse(manifestResponse([]));
      },
      sleep: async () => {},
    });
    expect((await adapter.fetchPage(null, {})).unwrap().publisherRequest).toBe(
      PUBLISHER_REQUEST.ANSWERED,
    );
    await adapter.getTotalCount(new AbortController().signal);
    const before = requests;
    const page = (await adapter.fetchPage(null, {})).unwrap();
    expect(requests).toBe(before);
    expect(page.publisherRequest).toBe(PUBLISHER_REQUEST.NONE);
  });

  it("reports the two publisher inventories as one source total", async () => {
    const adapter = createAtFindokAdapter({
      now: () => new Date("2026-08-12T00:00:00Z"),
      request: async () => readOfResponse(manifestResponse()),
      sleep: async () => {},
    });
    expect(await adapter.getTotalCount(new AbortController().signal)).toEqual({
      type: "count",
      total: 2,
      basis: "own-listing",
    });
  });

  it("throws on a malformed manifest rather than banking an empty source", async () => {
    const adapter = createAtFindokAdapter({
      now: () => new Date("2026-08-12T00:00:00Z"),
      request: async () =>
        readOfResponse(
          new Response(Bun.gzipSync(JSON.stringify({ data: [] }))),
        ),
      sleep: async () => {},
    });
    expect((await adapter.fetchPage(null, {})).isErr()).toBe(true);
  });

  it("ignores malformed rows the publisher marks outside its active inventory", () => {
    const manifest = parseFindokManifest(
      "bfg",
      JSON.stringify({
        generierungsdatum: "07.08.2026 06:16",
        data: [{ gueltig: false }, MANIFEST_ITEM],
      }),
    );

    expect(manifest.items.map(({ dokumentId }) => dokumentId)).toEqual([
      DOCUMENT_ID,
    ]);
  });

  for (const rejected of [
    { gueltig: true },
    { ...MANIFEST_ITEM, pathZip: "https://invalid.example/document.zip" },
    { ...MANIFEST_ITEM, appdat: "invalid" },
    null,
    MANIFEST_ITEM,
  ]) {
    it(`quarantines a rejected manifest member ${JSON.stringify(rejected)} and advances alongside a healthy decision`, async () => {
      const responses = [
        manifestResponse([MANIFEST_ITEM, rejected]),
        await detailResponse(),
      ];
      const adapter = createAtFindokAdapter({
        now: () => new Date("2026-08-12T00:00:00Z"),
        request: async () =>
          readOfResponse(
            responses.shift() ?? new Response(null, { status: 500 }),
          ),
        sleep: async () => {},
      });
      const page = (await adapter.fetchPage(null, {})).unwrap();
      expect(responses).toHaveLength(0);
      expect(page.decisions).toHaveLength(2);
      expect(page.itemBuildFailures).toEqual([
        { kind: ITEM_BUILD_FAILURE_KIND.LISTING_INVALID, reference: null },
      ]);
      for (const decision of page.decisions) {
        expect(
          Bun.deepEquals(
            decision.metadata["sourceAttribution"],
            decision.isListingOnly ? LISTING_CREDIT : DECISION_CREDIT,
          ),
        ).toBe(true);
      }
      const quarantined = page.decisions.find(
        ({ isListingOnly }) => isListingOnly,
      );
      expect(quarantined?.sourceDocumentId).toStartWith("findok-quarantine:");
      expect(quarantined?.documentUrl).toBeUndefined();
      expect(quarantined?.metadata["detailStatus"]).toBe(
        toPlainText("item_build_failed").unwrap(),
      );
      expect(quarantined?.sourceRaw).toBeDefined();
      const parts = decodeSourceRawEnvelope(quarantined?.sourceRaw ?? "");
      expect(JSON.parse(parts?.["listing"] ?? "null")).toEqual(rejected);
      expect(
        page.decisions.find(
          ({ sourceDocumentId }) => sourceDocumentId === DOCUMENT_ID,
        )?.isListingOnly,
      ).not.toBe(true);
      expect(page.nextCursor).not.toBeNull();
      const repeated = parseFindokManifest(
        "bfg",
        JSON.stringify({
          generierungsdatum: "07.08.2026 06:16",
          data: [MANIFEST_ITEM, rejected],
        }),
      );
      expect(
        repeated.items.find(({ type }) => type === "quarantine")?.dokumentId,
      ).toBe(quarantined?.sourceDocumentId);
    });
  }

  it("quarantines an invalid publisher UUID without hiding later documents", async () => {
    const invalidIdentity = {
      ...MANIFEST_ITEM,
      stammNr: 152_256,
      pathZip: "152/152256/152256.zip",
      pathPdf: "152/152256/152256.1.pdf",
      gz: "RV/4100260/2026",
      dokumentId: "not-a-uuid",
    };
    const adapter = createAtFindokAdapter({
      now: () => new Date("2026-08-12T00:00:00Z"),
      request: async () =>
        readOfResponse(manifestResponse([invalidIdentity, MANIFEST_ITEM])),
      sleep: async () => {},
    });
    const reconciliation = reconciliationOf(adapter);
    const listing = await reconciliation.listSlicePage({
      slice: "2026-bfg",
      page: 0,
    });
    expect(listing.items).toHaveLength(2);
    expect(
      listing.items.some(
        ({ identity }) =>
          identity.type === "document" &&
          identity.sourceDocumentId.startsWith("findok-quarantine:"),
      ),
    ).toBe(true);
    expect(
      listing.items.some(
        ({ identity }) =>
          identity.type === "document" &&
          identity.sourceDocumentId === DOCUMENT_ID,
      ),
    ).toBe(true);
    const quarantine = listing.items.find(
      ({ identity }) =>
        identity.type === "document" &&
        identity.sourceDocumentId.startsWith("findok-quarantine:"),
    );
    expect(await reconciliation.buildDecision(quarantine?.payload)).toEqual({
      type: "detail-unavailable",
    });
  });

  it("lists year slices with the crawl identity and parks absent detail", async () => {
    const responses = [
      manifestResponse(),
      new Response(null, { status: 404 }),
      new Response(null, { status: 404 }),
    ];
    const adapter = createAtFindokAdapter({
      now: () => new Date("2026-08-12T00:00:00Z"),
      request: async () => {
        const response = responses.shift();
        if (response === undefined) {
          throw new Error("Unexpected Findok request");
        }
        return readOfResponse(response);
      },
      sleep: async () => {},
    });
    const reconciliation = reconciliationOf(adapter);
    const listing = await reconciliation.listSlicePage({
      slice: "2026-bfg",
      page: 0,
    });
    expect(listing.items.at(0)?.identity).toEqual({
      type: "document",
      sourceDocumentId: DOCUMENT_ID,
    });
    const payload = listing.items.at(0)?.payload;
    expect(payload).toEqual({ collection: "bfg", item: MANIFEST_ITEM });
    const queued = {
      collection: "bfg",
      item: parseFindokManifest(
        "bfg",
        JSON.stringify({
          generierungsdatum: "07.08.2026 06:16",
          data: [MANIFEST_ITEM],
        }),
      ).items.at(0),
    };
    expect(queued.item?.type).toBe("document");
    expect(reconciliation.revisionOf(queued)).toEqual(
      reconciliation.revisionOf(payload),
    );
    expect(await reconciliation.buildDecision(payload)).toEqual({
      type: "detail-unavailable",
    });
    expect(await reconciliation.buildDecision(queued)).toEqual({
      type: "detail-unavailable",
    });
  });
  it("reads both entries of the archive it already downloaded", async () => {
    // The capture is one decision as the ministry files it: the text of the
    // decision and the headnotes drawn from it, in one archive.
    const archive = await loadDocxArchive(
      await Bun.file(
        new URL(
          "../parsers/__fixtures__/at-findok-152649.zip",
          import.meta.url,
        ),
      ).bytes(),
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
    const manifest = parseFindokManifest(
      "bfg",
      JSON.stringify({
        generierungsdatum: "18.09.2026 06:17",
        data: [
          {
            ...MANIFEST_ITEM,
            stammNr: 152_649,
            appdat: "10.09.2026",
            pathZip: "152/152649/152649.zip",
            pathPdf: "152/152649/152649.1.pdf",
            gz: "RV/2100968/2026",
            dokumentId: "ffa6f670-dc36-42cc-ae37-52683327a048",
          },
        ],
      }),
    );
    const item = manifest.items.at(0);
    if (item === undefined) {
      throw new Error("the manifest fixture states no row");
    }

    const decision = assembleAtFindokDecision(
      { collection: "bfg", item },
      { documentXml, headnoteXml },
    );

    expect(
      Object.keys(decodeSourceRawEnvelope(decision.sourceRaw ?? "") ?? {}),
    ).toEqual(["listing", "document-xml", "headnote-xml"]);
    // The sentence lives in an element of its own, which a reader of the
    // decision text's body element never finds.
    expect(decision.textFields.legalSentence).toMatchObject({
      type: "present",
    });
    expect(decision.textFields.summary).toMatchObject({ type: "present" });
    expect(Bun.deepEquals(decision.metadata["headnoteNumbers"], ["1"])).toBe(
      true,
    );
    expect(decision.metadata["headnoteStatutes"]).not.toEqual([]);
    expect(decision.metadata["subjectCodes"]).not.toEqual([]);
    expect(
      Bun.deepEquals(decision.metadata["sourceAttribution"], DECISION_CREDIT),
    ).toBe(true);
    expect(decision.metadata["findokGid"]).toContain("_");
  });

  it("refuses a Findok decision XML belonging to another decision in assembleAtFindokDecision, keeps the raw payload, and leaks no wrong-decision facts", async () => {
    const manifest = parseFindokManifest(
      "bfg",
      JSON.stringify({
        generierungsdatum: "07.08.2026 06:16",
        data: [MANIFEST_ITEM],
      }),
    );
    const item = manifest.items.at(0);
    if (item === undefined) {
      throw new Error("manifest fixture has no row");
    }
    const otherXml = await Bun.file(
      new URL(
        "../parsers/__fixtures__/at-findok-bfg-umbrueche.xml",
        import.meta.url,
      ),
    ).text();
    const wrongHeadnoteXml =
      "<Segmente><Grundk><stammnr>125328</stammnr><matbez_erf>WRONG_HEADNOTE_KEYWORD_SENTINEL</matbez_erf></Grundk><Segk><rsnr>99</rsnr><ngesamt>WRONG_STATUTE_SENTINEL</ngesamt><txtascii>WRONG_HEADNOTE_SENTENCE_SENTINEL</txtascii></Segk></Segmente>";
    const decision = assembleAtFindokDecision(
      { collection: "bfg", item },
      { documentXml: otherXml, headnoteXml: wrongHeadnoteXml },
    );

    expect(decision.isListingOnly).toBe(true);
    const detailStatus: unknown = decision.metadata["detailStatus"];
    expect(detailStatus).toBe("detail-identity-mismatch");
    expect(decision.fulltext).toBeUndefined();
    const envelope = decodeSourceRawEnvelope(decision.sourceRaw ?? "");
    expect(envelope?.["document-xml"]).toBe(otherXml);
    expect(envelope?.["headnote-xml"]).toBe(wrongHeadnoteXml);

    // No value existing only in the wrong decision XML or wrong headnote XML
    // may appear anywhere in the result outside the raw envelope.
    const withoutRaw = JSON.stringify({ ...decision, sourceRaw: undefined });
    for (const wrongSentinel of [
      "125328",
      "RV/2100288/2018",
      "ECLI:AT:BFG:2019:RV.2100288.2018",
      "2dcc2361-fff7-4d02-8f65-70e46cc21004",
      "13.08.2019",
      "WRONG_HEADNOTE_KEYWORD_SENTINEL",
      "WRONG_STATUTE_SENTINEL",
      "WRONG_HEADNOTE_SENTENCE_SENTINEL",
    ]) {
      expect(withoutRaw).not.toContain(wrongSentinel);
    }
  });

  it("refuses individual conflicts on stammnr, authority, day, or docket and refuses when no strong fact agrees", async () => {
    const manifest = parseFindokManifest(
      "bfg",
      JSON.stringify({
        generierungsdatum: "07.08.2026 06:16",
        data: [MANIFEST_ITEM],
      }),
    );
    const item = manifest.items.at(0);
    if (item === undefined) {
      throw new Error("manifest fixture has no row");
    }
    const baseXml = await xmlFixture();
    const cases = [
      {
        label: "stammnr",
        xml: baseXml.replaceAll("152257", () => "999999"),
      },
      {
        label: "behoerde",
        xml: baseXml.replace(
          "<behoerde>BFG</behoerde>",
          () => "<behoerde>UFS</behoerde>",
        ),
      },
      {
        label: "day",
        xml: baseXml.replace(
          "<appdat>14.07.2026</appdat>",
          () => "<appdat>15.07.2026</appdat>",
        ),
      },
      {
        label: "docket",
        xml: baseXml.replace(
          "<gz>RV/7500368/2026</gz>",
          () => "<gz>RV/9999999/2026</gz>",
        ),
      },
    ];
    for (const { label, xml } of cases) {
      const decision = assembleAtFindokDecision(
        { collection: "bfg", item },
        { documentXml: xml },
      );
      expect(decision.isListingOnly, label).toBe(true);
      const detailStatus: unknown = decision.metadata["detailStatus"];
      expect(detailStatus, label).toBe("detail-identity-mismatch");
      expect(decision.fulltext, label).toBeUndefined();
    }

    // Missing both strong identity fields (stammnr and gz) stays listing-only
    // with detail-identity-missing and never silently attaches text.
    const missingIdentityXml = baseXml
      .replace(/<stammnr>[^<]*<\/stammnr>/gu, "")
      .replace(/<gz>[^<]*<\/gz>/gu, "");
    const missingIdentity = assembleAtFindokDecision(
      { collection: "bfg", item },
      { documentXml: missingIdentityXml },
    );
    expect(missingIdentity.isListingOnly).toBe(true);
    const missingStatus: unknown = missingIdentity.metadata["detailStatus"];
    expect(missingStatus).toBe("detail-identity-missing");
    expect(missingIdentity.fulltext).toBeUndefined();

    // Missing optional authority/day is allowed when a strong fact (stammnr/docket) agrees.
    const missingOptional = baseXml
      .replace(/<behoerde>[^<]*<\/behoerde>/gu, "")
      .replace(/<appdat>[^<]*<\/appdat>/gu, "");
    const accepted = assembleAtFindokDecision(
      { collection: "bfg", item },
      { documentXml: missingOptional },
    );
    expect(accepted.isListingOnly).not.toBe(true);
  });

  it("refuses both decisions when two valid Findok archives are swapped on live fetch while each right pair succeeds", async () => {
    const itemA = MANIFEST_ITEM;
    const itemB = {
      ...MANIFEST_ITEM,
      stammNr: 152_649,
      appdat: "10.09.2026",
      pathZip: "152/152649/152649.zip",
      pathPdf: "152/152649/152649.1.pdf",
      gz: "RV/2100968/2026",
      dokumentId: "ffa6f670-dc36-42cc-ae37-52683327a048",
    };
    const xmlA = await xmlFixture();
    const archiveB = await loadDocxArchive(
      await Bun.file(
        new URL(
          "../parsers/__fixtures__/at-findok-152649.zip",
          import.meta.url,
        ),
      ).bytes(),
      { maxEntries: 20, maxEntryBytes: 4_000_000, maxTotalBytes: 4_000_000 },
    );
    const xmlB = await archiveB.readEntryString(
      "Gesamt/152649.Entscheidungstext.xml",
    );
    if (xmlB === null) {
      panic("Expected Findok fixture 152649 XML");
    }
    const zipFor = async (stammNr: number, xml: string) => {
      const zip = new ZipArchive();
      zip.set(`Gesamt/${stammNr}.Entscheidungstext.xml`, xml);
      return await zip.generate({ compression: "store" });
    };
    const manifestBytes = Bun.gzipSync(
      JSON.stringify({
        generierungsdatum: "18.09.2026 06:17",
        data: [itemA, itemB],
      }),
    );

    const runLive = async (zipA: Uint8Array, zipB: Uint8Array) => {
      const adapter = createAtFindokAdapter({
        now: () => new Date("2026-09-18T08:00:00Z"),
        request: async (target) => {
          const url = new URL(target);
          if (url.pathname.endsWith("/bestandsliste-bfg.gz")) {
            return readOfResponse(new Response(manifestBytes));
          }
          if (url.pathname.endsWith(`/${itemA.pathZip}`)) {
            return readOfResponse(new Response(zipA));
          }
          if (url.pathname.endsWith(`/${itemB.pathZip}`)) {
            return readOfResponse(new Response(zipB));
          }
          return panic(`Unexpected Findok request ${url.pathname}`);
        },
        sleep: async () => {},
      });
      const page = await adapter.fetchPage(null, {});
      return page.unwrap().decisions;
    };

    // Correctly paired live fetch: both decisions receive text.
    const matchedDecisions = await runLive(
      await zipFor(itemA.stammNr, xmlA),
      await zipFor(itemB.stammNr, xmlB),
    );
    expect(matchedDecisions).toHaveLength(2);
    for (const decision of matchedDecisions) {
      expect(decision.isListingOnly).not.toBe(true);
      expect(decision.fulltext).toBeTruthy();
    }

    // Swapped live fetch: neither receives text and both stay listing-only.
    const swappedDecisions = await runLive(
      await zipFor(itemA.stammNr, xmlB),
      await zipFor(itemB.stammNr, xmlA),
    );
    expect(swappedDecisions).toHaveLength(2);
    for (const decision of swappedDecisions) {
      expect(decision.isListingOnly).toBe(true);
      const detailStatus: unknown = decision.metadata["detailStatus"];
      expect(detailStatus).toBe("detail-identity-mismatch");
      expect(decision.fulltext).toBeUndefined();
    }
  });

  it("refuses non-docket shared words, mixed Grundk groups, foreign Segk stammnr, foreign headnotes, and foreign partial XMLs", async () => {
    const manifest = parseFindokManifest(
      "bfg",
      JSON.stringify({
        generierungsdatum: "07.08.2026 06:16",
        data: [
          {
            ...MANIFEST_ITEM,
            gz: "RV/7500368/2026 (vereint)",
          },
        ],
      }),
    );
    const item = manifest.items.at(0);
    if (item === undefined) {
      panic("manifest fixture has no row");
    }
    const baseXml = await xmlFixture();

    // 1. Two different dockets sharing only "(vereint)" (with no stammnr) must not match.
    const sharedWordOnly = baseXml
      .replace(/<stammnr>[^<]*<\/stammnr>/gu, "")
      .replace(
        "<gz>RV/7500368/2026</gz>",
        () => "<gz>RV/9999999/2025 (vereint)</gz>",
      );
    const wordResult = assembleAtFindokDecision(
      { collection: "bfg", item },
      { documentXml: sharedWordOnly },
    );
    expect(wordResult.isListingOnly).toBe(true);
    expect(wordResult.fulltext).toBeUndefined();

    // 2. Mixed Grundk groups (stammnr in group A, docket in group B) must refuse.
    const mixedGroups = baseXml.replace(
      "</Grundk>",
      () =>
        "</Grundk><Grundk><stammnr>152649</stammnr><behoerde>BFG</behoerde><appdat>14.07.2026</appdat><gz>RV/7500368/2026</gz></Grundk>",
    );
    const mixedResult = assembleAtFindokDecision(
      { collection: "bfg", item },
      {
        documentXml: mixedGroups.replace(
          "<gz>RV/7500368/2026</gz>",
          () => "<gz>RV/1111111/2020</gz>",
        ),
      },
    );
    expect(mixedResult.isListingOnly).toBe(true);
    expect(mixedResult.fulltext).toBeUndefined();

    // 3. Correct Grundk + Segk carrying a foreign stammnr must refuse.
    const foreignSegk = baseXml.replace(
      "<Segk>",
      () => "<Segk><stammnr>152649</stammnr>",
    );
    const segkResult = assembleAtFindokDecision(
      { collection: "bfg", item },
      { documentXml: foreignSegk },
    );
    expect(segkResult.isListingOnly).toBe(true);
    expect(segkResult.fulltext).toBeUndefined();

    // 4. Correct decision XML + foreign Rechtssaetze.xml quarantines headnote without leaking its facts.
    const archive152649 = await loadDocxArchive(
      await Bun.file(
        new URL(
          "../parsers/__fixtures__/at-findok-152649.zip",
          import.meta.url,
        ),
      ).bytes(),
      { maxEntries: 20, maxEntryBytes: 4_000_000, maxTotalBytes: 4_000_000 },
    );
    const foreignHeadnoteXml = await archive152649.readEntryString(
      "Gesamt/152649.Rechtssaetze.xml",
    );
    if (foreignHeadnoteXml === null) {
      panic("Expected 152649 headnote XML");
    }
    const rightDecisionWrongHeadnote = assembleAtFindokDecision(
      { collection: "bfg", item },
      { documentXml: baseXml, headnoteXml: foreignHeadnoteXml },
    );
    expect(rightDecisionWrongHeadnote.isListingOnly).not.toBe(true);
    expect(rightDecisionWrongHeadnote.fulltext).toBeTruthy();
    expect(rightDecisionWrongHeadnote.observationDetail).toBe(
      "secondary-refused",
    );
    const headnoteStatus: unknown =
      rightDecisionWrongHeadnote.metadata["headnoteDetailStatus"];
    expect(headnoteStatus).toBe("detail-identity-mismatch");
    expect(rightDecisionWrongHeadnote.textFields.legalSentence).toMatchObject({
      type: "absent",
      reason: "parse_failed",
    });
    const withoutRaw = JSON.stringify({
      ...rightDecisionWrongHeadnote,
      sourceRaw: undefined,
    });
    expect(withoutRaw).not.toContain("EKBSG");
    expect(withoutRaw).not.toContain("152649");

    // 5. Foreign partial decision XML (empty <txt>) must refuse and leak no foreign ECLI/summary/gid.
    const xml152649 = await archive152649.readEntryString(
      "Gesamt/152649.Entscheidungstext.xml",
    );
    if (xml152649 === null) {
      panic("Expected 152649 decision XML");
    }
    const foreignPartialXml = xml152649.replace(
      /<txt>[\s\S]*?<\/txt>/gu,
      "<txt></txt>",
    );
    const partialResult = assembleAtFindokDecision(
      { collection: "bfg", item },
      { documentXml: foreignPartialXml, headnoteXml: foreignHeadnoteXml },
    );
    expect(partialResult.isListingOnly).toBe(true);
    const partialStatus: unknown = partialResult.metadata["detailStatus"];
    expect(partialStatus).toBe("detail-identity-mismatch");
    const partialWithoutRaw = JSON.stringify({
      ...partialResult,
      sourceRaw: undefined,
    });
    expect(partialWithoutRaw).not.toContain("ECLI:AT:BFG:2026:RV.2100968.2026");
    expect(partialWithoutRaw).not.toContain("EKBSG");

    // 6a. A group carrying a foreign ECLI beside a matching group must refuse
    // as an identity mismatch so foreign text and foreign ECLI cannot enter.
    const foreignEcliBesideMatch = `<Segmente>
      <Segment><Grundk><ecli>ECLI:AT:BFG:2020:RV.1.2020</ecli></Grundk><Segk><txt>Foreign decision text</txt></Segk></Segment>
      <Segment><Grundk><stammnr>152257</stammnr></Grundk><Segk><txt>Correct decision text</txt></Segk></Segment>
    </Segmente>`;
    const foreignEcliBesideMatchResult = assembleAtFindokDecision(
      { collection: "bfg", item },
      { documentXml: foreignEcliBesideMatch },
    );
    expect(foreignEcliBesideMatchResult.isListingOnly).toBe(true);
    const foreignEcliBesideStatus: unknown =
      foreignEcliBesideMatchResult.metadata["detailStatus"];
    expect(foreignEcliBesideStatus).toBe("detail-identity-mismatch");
    expect(foreignEcliBesideMatchResult.fulltext).toBeUndefined();
    expect(
      JSON.stringify({ ...foreignEcliBesideMatchResult, sourceRaw: undefined }),
    ).not.toContain("ECLI:AT:BFG:2020:RV.1.2020");

    // 6b. An unidentified group (no identity fields at all) beside a matching
    // group must refuse as identity-missing.
    const unidentifiedBesideMatch = `<Segmente>
      <Segment><Grundk></Grundk><Segk><txt>Unidentified decision text</txt></Segk></Segment>
      <Segment><Grundk><stammnr>152257</stammnr></Grundk><Segk><txt>Correct decision text</txt></Segk></Segment>
    </Segmente>`;
    const unidentifiedResult = assembleAtFindokDecision(
      { collection: "bfg", item },
      { documentXml: unidentifiedBesideMatch },
    );
    expect(unidentifiedResult.isListingOnly).toBe(true);
    const unidentifiedStatus: unknown =
      unidentifiedResult.metadata["detailStatus"];
    expect(unidentifiedStatus).toBe("detail-identity-missing");
    expect(unidentifiedResult.fulltext).toBeUndefined();

    // 7. Two different dates inside one group must refuse.
    const conflictingDates = baseXml.replace(
      "<appdat>14.07.2026</appdat>",
      () => "<appdat>14.07.2026</appdat><appdat>14.07.2020</appdat>",
    );
    const twoDatesResult = assembleAtFindokDecision(
      { collection: "bfg", item },
      { documentXml: conflictingDates },
    );
    expect(twoDatesResult.isListingOnly).toBe(true);
    const twoDatesStatus: unknown = twoDatesResult.metadata["detailStatus"];
    expect(twoDatesStatus).toBe("detail-identity-mismatch");
    expect(twoDatesResult.fulltext).toBeUndefined();

    // 8. Empty Grundk that gives no text and no facts does not count as a contributing segment.
    const withEmptyGrundk = baseXml.replace(
      "</Segmente>",
      () => "<Segment><Grundk/></Segment></Segmente>",
    );
    const emptyGrundkResult = assembleAtFindokDecision(
      { collection: "bfg", item },
      { documentXml: withEmptyGrundk },
    );
    expect(emptyGrundkResult.isListingOnly).not.toBe(true);
    expect(emptyGrundkResult.fulltext).toBeTruthy();

    // 9. Two Grundk in ONE Segment where the first carries only a foreign ECLI
    //    must refuse and never leak the foreign ECLI or text.
    const twoGrundkForeignEcli = `<Segmente><Segment><Grundk><ecli>ECLI:AT:BFG:2020:RV.1.2020</ecli></Grundk><Grundk><stammnr>152257</stammnr></Grundk><Segk><txt>Decision text</txt></Segk></Segment></Segmente>`;
    const foreignEcliResult = assembleAtFindokDecision(
      { collection: "bfg", item },
      { documentXml: twoGrundkForeignEcli },
    );
    expect(foreignEcliResult.isListingOnly).toBe(true);
    const foreignEcliStatus: unknown =
      foreignEcliResult.metadata["detailStatus"];
    expect(foreignEcliStatus).toBe("detail-identity-mismatch");
    expect(foreignEcliResult.fulltext).toBeUndefined();
    expect(
      JSON.stringify({ ...foreignEcliResult, sourceRaw: undefined }),
    ).not.toContain("ECLI:AT:BFG:2020:RV.1.2020");

    // 10. Two Grundk in ONE Segment where the first carries non-identity facts
    //     without its own evidence must refuse as detail-identity-missing.
    const twoGrundkUnidentified = `<Segmente><Segment><Grundk><betreff>Foreign subject</betreff></Grundk><Grundk><stammnr>152257</stammnr></Grundk><Segk><txt>Decision text</txt></Segk></Segment></Segmente>`;
    const twoGrundkResult = assembleAtFindokDecision(
      { collection: "bfg", item },
      { documentXml: twoGrundkUnidentified },
    );
    expect(twoGrundkResult.isListingOnly).toBe(true);
    const twoGrundkStatus: unknown = twoGrundkResult.metadata["detailStatus"];
    expect(twoGrundkStatus).toBe("detail-identity-missing");
    expect(twoGrundkResult.fulltext).toBeUndefined();
    expect(
      JSON.stringify({ ...twoGrundkResult, sourceRaw: undefined }),
    ).not.toContain("Foreign subject");

    // 11. Single Grundk with matching stammnr but a foreign ECLI must refuse.
    const singleForeignEcli = baseXml.replace(
      "<ecli>ECLI:AT:BFG:2026:RV.7500368.2026</ecli>",
      () => "<ecli>ECLI:AT:BFG:2020:RV.1.2020</ecli>",
    );
    const singleEcliResult = assembleAtFindokDecision(
      { collection: "bfg", item },
      { documentXml: singleForeignEcli },
    );
    expect(singleEcliResult.isListingOnly).toBe(true);
    const singleEcliStatus: unknown = singleEcliResult.metadata["detailStatus"];
    expect(singleEcliStatus).toBe("detail-identity-mismatch");
    expect(singleEcliResult.fulltext).toBeUndefined();
  });

  it.each(
    (["grundk", "segk", "none", "wrong"] as const).flatMap((evidence) =>
      (["first", "second"] as const).flatMap((position) =>
        (["decision", "headnote"] as const).map((member) => ({
          evidence,
          position,
          member,
        })),
      ),
    ),
  )(
    "enforces segment-bound identity ($evidence, $position segment, $member file)",
    async ({ evidence, position, member }) => {
      const manifest = parseFindokManifest(
        "bfg",
        JSON.stringify({
          generierungsdatum: "07.08.2026 06:16",
          data: [MANIFEST_ITEM],
        }),
      );
      const item = manifest.items.at(0);
      if (item === undefined) {
        panic("manifest fixture has no row");
      }
      const validDecisionXml = await xmlFixture();
      const bodyTag = member === "decision" ? "txt" : "txtascii";
      const anchorSegment = `<Segment><Grundk><stammnr>152257</stammnr></Grundk><Segk><${bodyTag}>Anchor body</${bodyTag}></Segk></Segment>`;
      let targetSegment: string;
      switch (evidence) {
        case "grundk":
          targetSegment = `<Segment><Grundk><stammnr>152257</stammnr></Grundk><Segk><${bodyTag}>Target body</${bodyTag}></Segk></Segment>`;
          break;
        case "segk":
          targetSegment = `<Segment><Grundk><behoerde>BFG</behoerde></Grundk><Segk><stammnr>152257</stammnr><${bodyTag}>Target body</${bodyTag}></Segk></Segment>`;
          break;
        case "none":
          targetSegment = `<Segment><Segk><${bodyTag}>Target body</${bodyTag}></Segk></Segment>`;
          break;
        case "wrong":
          targetSegment = `<Segment><Grundk><stammnr>999999</stammnr></Grundk><Segk><${bodyTag}>Target body</${bodyTag}></Segk></Segment>`;
          break;
      }
      const ordered =
        position === "first"
          ? `${targetSegment}${anchorSegment}`
          : `${anchorSegment}${targetSegment}`;
      const testedXml = `<Segmente>${ordered}</Segmente>`;
      const shouldAccept = evidence === "grundk" || evidence === "segk";
      const expectedText =
        position === "first"
          ? "Target body\n\nAnchor body"
          : "Anchor body\n\nTarget body";

      if (member === "decision") {
        const decision = assembleAtFindokDecision(
          { collection: "bfg", item },
          { documentXml: testedXml },
        );
        if (shouldAccept) {
          expect(decision.isListingOnly).not.toBe(true);
          expect(decision.fulltext).toBe(expectedText);
        } else {
          expect(decision.isListingOnly).toBe(true);
          expect(decision.fulltext).toBeUndefined();
          const status: unknown = decision.metadata["detailStatus"];
          expect(status).toBe(
            evidence === "none"
              ? "detail-identity-missing"
              : "detail-identity-mismatch",
          );
        }
        return;
      }

      const decision = assembleAtFindokDecision(
        { collection: "bfg", item },
        { documentXml: validDecisionXml, headnoteXml: testedXml },
      );
      expect(decision.isListingOnly).not.toBe(true);
      expect(decision.fulltext).toBeTruthy();
      if (shouldAccept) {
        expect(decision.textFields.legalSentence).toMatchObject({
          type: "present",
          text: expectedText,
        });
        expect(decision.observationDetail).toBeUndefined();
      } else {
        expect(decision.textFields.legalSentence).toMatchObject({
          type: "absent",
          reason: "parse_failed",
        });
        expect(decision.observationDetail).toBe("secondary-refused");
        const status: unknown = decision.metadata["headnoteDetailStatus"];
        expect(status).toBe(
          evidence === "none"
            ? "detail-identity-missing"
            : "detail-identity-mismatch",
        );
      }
    },
  );

  it("returns all three Findok identity failures", async () => {
    const items = [0, 1, 2].map((index) => ({
      ...MANIFEST_ITEM,
      stammNr: 152_257 + index,
      pathZip: `152/${152_257 + index}/${152_257 + index}.zip`,
      pathPdf: `152/${152_257 + index}/${152_257 + index}.1.pdf`,
      dokumentId: `ffa6f670-dc36-42cc-ae37-52683327a10${index}`,
    }));
    const otherXml = await Bun.file(
      new URL(
        "../parsers/__fixtures__/at-findok-bfg-umbrueche.xml",
        import.meta.url,
      ),
    ).text();
    const manifestBytes = Bun.gzipSync(
      JSON.stringify({
        generierungsdatum: "18.09.2026 06:17",
        data: items,
      }),
    );
    const adapter = createAtFindokAdapter({
      now: () => new Date("2026-09-18T08:00:00Z"),
      request: async (target) => {
        const url = new URL(target);
        if (url.pathname.endsWith("/bestandsliste-bfg.gz")) {
          return readOfResponse(new Response(manifestBytes));
        }
        const match = items.find((row) =>
          url.pathname.endsWith(`/${row.pathZip}`),
        );
        if (match === undefined) {
          return panic(`Unexpected Findok request ${url.pathname}`);
        }
        const zip = new ZipArchive();
        zip.set(`Gesamt/${match.stammNr}.Entscheidungstext.xml`, otherXml);
        return readOfResponse(
          new Response(await zip.generate({ compression: "store" })),
        );
      },
      sleep: async () => {},
    });
    const result = await adapter.fetchPage(null, {});
    const page = result.unwrap();
    expect(page.decisions).toHaveLength(3);
    for (const decision of page.decisions) {
      expect(decision.identityFailure?.reason).toBe("detail-identity-mismatch");
      expect(decision.identityFailure?.slice).toBeTruthy();
    }
  });

  const buildFromFixtureXml = async (
    itemOverrides: { gz?: string },
    xmlTransform: (xml: string) => string,
  ) => {
    const item = { ...MANIFEST_ITEM, ...itemOverrides };
    const rawXml = xmlTransform(
      await Bun.file(
        new URL(
          "../parsers/__fixtures__/at-findok-bfg-2026.xml",
          import.meta.url,
        ),
      ).text(),
    );
    const manifestBytes = Bun.gzipSync(
      JSON.stringify({ generierungsdatum: "18.09.2026 06:17", data: [item] }),
    );
    const zip = new ZipArchive();
    zip.set(`Gesamt/${item.stammNr}.Entscheidungstext.xml`, rawXml);
    const zipBytes = await zip.generate({ compression: "store" });
    const adapter = createAtFindokAdapter({
      now: () => new Date("2026-09-18T08:00:00Z"),
      request: async (target) => {
        const url = new URL(target);
        if (url.pathname.endsWith("/bestandsliste-bfg.gz")) {
          return readOfResponse(new Response(manifestBytes));
        }
        return readOfResponse(new Response(zipBytes));
      },
      sleep: async () => {},
    });
    const page = await adapter.fetchPage(null, {});
    expect(page.isOk()).toBe(true);
    const [decision] = page.unwrap().decisions;
    if (decision === undefined) {
      return panic("expected one Findok decision");
    }
    return decision;
  };

  it.each([
    "RV/7500368/2026 und RV/7500369/2026",
    "RV/7500368/2026 bis RV/7500369/2026",
    "RV/7500368/2026 - RV/7500369/2026",
    "RV/7500368/2026 + RV/7500369/2026",
    "RV/7500368/2026 RV/7500369/2026",
    "RV/7500368/2026 u.a.",
    "RV/7500368/2026 ua",
    "RV/7500368/2026-RS1",
    "RV/7500368/2026.",
    "GZ RV/7500368/2026",
    "RV/7500368-7500370/2026",
  ])(
    "accepts matching ECLI against joined or suffixed docket %s",
    async (gz) => {
      const decision = await buildFromFixtureXml({ gz }, (xml) =>
        xml.replace("<gz>RV/7500368/2026</gz>", () => `<gz>${gz}</gz>`),
      );
      expect(decision.isListingOnly).not.toBe(true);
      expect(decision.fulltext).toBeTruthy();
      expect(decision).toMatchObject({
        ecli: "ECLI:AT:BFG:2026:RV.7500368.2026",
      });
    },
  );

  it("accepts ECLI matching the second docket when row names one and file names both", async () => {
    const decision = await buildFromFixtureXml(
      { gz: "RV/7500369/2026" },
      (xml) =>
        xml.replace(
          "<gz>RV/7500368/2026</gz>",
          () => "<gz>RV/7500368/2026, RV/7500369/2026</gz>",
        ),
    );
    expect(decision.isListingOnly).not.toBe(true);
    expect(decision.fulltext).toBeTruthy();
  });

  it("refuses ECLI with a foreign docket and enforces whole-docket boundaries", async () => {
    const foreign = await buildFromFixtureXml({}, (xml) =>
      xml.replace(
        "ECLI:AT:BFG:2026:RV.7500368.2026",
        () => "ECLI:AT:BFG:2026:RV.7999999.2026",
      ),
    );
    expect(foreign).toMatchObject({
      isListingOnly: true,
      metadata: { detailStatus: "detail-identity-mismatch" },
    });

    // RV/1/2026 must not match RV/11/2026.
    const boundary = await buildFromFixtureXml({ gz: "RV/11/2026" }, (xml) =>
      xml
        .replace("<gz>RV/7500368/2026</gz>", () => "<gz>RV/11/2026</gz>")
        .replace(
          "ECLI:AT:BFG:2026:RV.7500368.2026",
          () => "ECLI:AT:BFG:2026:RV.1.2026",
        ),
    );
    expect(boundary).toMatchObject({
      isListingOnly: true,
      metadata: { detailStatus: "detail-identity-mismatch" },
    });
  });

  it("refuses a foreign-country ECLI as an identity mismatch", async () => {
    const decision = await buildFromFixtureXml({}, (xml) =>
      xml.replace(
        "ECLI:AT:BFG:2026:RV.7500368.2026",
        () => "ECLI:DE:BFH:2020:U.010120.IR1.20.0",
      ),
    );
    expect(decision).toMatchObject({
      isListingOnly: true,
      metadata: { detailStatus: "detail-identity-mismatch" },
    });
  });

  it.each([
    "ECLI:AT:BFG:2020",
    "ECLI:AT:BFG:2020: RV.1.2020",
    "ECLI AT:BFG:2020:RV.1.2020",
    "AT:BFG:2020:RV.1.2020",
    "ECLI:AT:BFG:2020:RV.1.2020 (x)",
    "ECLI:AT:BFG:2026:RV.7500368.20269",
    "ECLI:AT:BFG:2026:RV7100001.2026",
    "ECLI:AT:BFG:2026:???",
    "ECLI:AT:BFG:2026:RV..7500368.2026",
    "ECLI:AT:BFG:2026:FSRV.9.2026",
    "ECLI:AT:BFG:2026:RV.7500368.2026.1.0",
  ])(
    "keeps decision, drops uncomparable or malformed ECLI %s, and reports it in metadata",
    async (broken) => {
      const decision = await buildFromFixtureXml({}, (xml) =>
        xml.replace("ECLI:AT:BFG:2026:RV.7500368.2026", () => broken),
      );
      expect(decision.isListingOnly).not.toBe(true);
      expect(decision.fulltext).toBeTruthy();
      expect(decision.ecli).toBeUndefined();
      expect(decision.metadata["ecli"]).toBeUndefined();
      expect(decision.documentAst.metadata).toMatchObject({ ecli: null });
      expect(decision.metadata).toMatchObject({ malformedEcli: broken });
    },
  );

  it.each([
    ["RV/0123-W/02", "ECLI:AT:BFG:2026:RV.9.2026"],
    ["RV/7500368/26", "ECLI:AT:BFG:2026:RV.9.2026"],
    ["FSRV/7500368/2026", "ECLI:AT:BFG:2026:FSRV.9.2026"],
  ])(
    "drops ECLI when docket %s cannot be compared against %s",
    async (gz, ecli) => {
      const decision = await buildFromFixtureXml({ gz }, (xml) =>
        xml
          .replace("<gz>RV/7500368/2026</gz>", () => `<gz>${gz}</gz>`)
          .replace("ECLI:AT:BFG:2026:RV.7500368.2026", () => ecli),
      );
      expect(decision.isListingOnly).not.toBe(true);
      expect(decision.fulltext).toBeTruthy();
      expect(decision.ecli).toBeUndefined();
      expect(decision.metadata["ecli"]).toBeUndefined();
      expect(decision.documentAst.metadata).toMatchObject({ ecli: null });
      expect(decision.metadata).toMatchObject({ malformedEcli: ecli });
    },
  );

  it("normalizes whitespace around docket slashes across row, XML, and ECLI", async () => {
    const spaced = "RV / 7500368 / 2026";
    const matched = await buildFromFixtureXml({ gz: spaced }, (xml) =>
      xml.replace("<gz>RV/7500368/2026</gz>", () => `<gz>${spaced}</gz>`),
    );
    expect(matched.isListingOnly).not.toBe(true);
    expect(matched.fulltext).toBeTruthy();
    expect(matched).toMatchObject({ ecli: "ECLI:AT:BFG:2026:RV.7500368.2026" });

    const foreign = await buildFromFixtureXml({ gz: spaced }, (xml) =>
      xml
        .replace("<gz>RV/7500368/2026</gz>", () => `<gz>${spaced}</gz>`)
        .replace(
          "ECLI:AT:BFG:2026:RV.7500368.2026",
          () => "ECLI:AT:BFG:2026:RV.7500369.2026",
        ),
    );
    expect(foreign).toMatchObject({
      isListingOnly: true,
      metadata: { detailStatus: "detail-identity-mismatch" },
    });
  });

  it.each([
    "RV/7500368/2026 und RV/7500369/2026",
    "RV/7500368/2026 + RV/7500369/2026",
    "RV/7500368/2026 bis RV/7500369/2026",
    "RV/7500368/2026 - RV/7500369/2026",
    "RV/7500368/2026 u.a.",
    "RV/7500368/2026 ua",
  ])(
    "accepts one-sided joined docket %s in both directions and refuses unrelated lists",
    async (joinedGz) => {
      // Direction 1: single docket in row, joined list in XML.
      const xmlJoined = await buildFromFixtureXml({}, (xml) =>
        xml.replace("<gz>RV/7500368/2026</gz>", () => `<gz>${joinedGz}</gz>`),
      );
      expect(xmlJoined.isListingOnly).not.toBe(true);
      expect(xmlJoined.fulltext).toBeTruthy();
      expect(xmlJoined).toMatchObject({
        ecli: "ECLI:AT:BFG:2026:RV.7500368.2026",
      });

      // Direction 2: joined list in row, single docket in XML.
      const rowJoined = await buildFromFixtureXml(
        { gz: joinedGz },
        (xml) => xml,
      );
      expect(rowJoined.isListingOnly).not.toBe(true);
      expect(rowJoined.fulltext).toBeTruthy();
      expect(rowJoined).toMatchObject({
        ecli: "ECLI:AT:BFG:2026:RV.7500368.2026",
      });

      // Unrelated joined list/range in XML is refused.
      const unrelated = joinedGz
        .replace("7500368", "7500370")
        .replace("7500369", "7500371");
      const refusedXml = await buildFromFixtureXml({}, (xml) =>
        xml.replace("<gz>RV/7500368/2026</gz>", () => `<gz>${unrelated}</gz>`),
      );
      expect(refusedXml).toMatchObject({
        isListingOnly: true,
        metadata: { detailStatus: "detail-identity-mismatch" },
      });

      // Unrelated joined list in row is refused.
      const refusedRow = await buildFromFixtureXml(
        { gz: unrelated },
        (xml) => xml,
      );
      expect(refusedRow).toMatchObject({
        isListingOnly: true,
        metadata: { detailStatus: "detail-identity-mismatch" },
      });
    },
  );

  it.each([
    "<ecli><v>ECLI:AT:BFG:2020:RV.1.2020</v></ecli>",
    "<ecli>ECLI:AT:BFG:<b>2020</b>:RV.1.2020</ecli>",
    "<ecli>ECLI:AT:BFG:2026:<v>RV.7999999.2026</v></ecli>",
    "<ecli>ECLI:DE:<v>BFH</v>:2020:U.010120.IR1.20.0</ecli>",
  ])(
    "checks the assembled ECLI value across child elements and refuses %s",
    async (ecliElement) => {
      const decision = await buildFromFixtureXml({}, (xml) =>
        xml.replace(
          "<ecli>ECLI:AT:BFG:2026:RV.7500368.2026</ecli>",
          () => ecliElement,
        ),
      );
      expect(decision).toMatchObject({
        isListingOnly: true,
        metadata: { detailStatus: "detail-identity-mismatch" },
      });
    },
  );

  it("refuses a multi-Segk document when any Segk lacks a matching stammnr", async () => {
    const unnumberedSegk = await buildFromFixtureXml({}, (xml) =>
      xml.replace(
        "</Segment>",
        () =>
          "<Segk><txt>Fremder Text ohne Stammnummer.</txt></Segk></Segment>",
      ),
    );
    expect(unnumberedSegk).toMatchObject({
      isListingOnly: true,
      metadata: { detailStatus: "detail-identity-missing" },
    });
  });

  it("treats ranges as one (prefix, first, last, year) unit: refuses 2025 vs 2026 and accepts spacing variants in both directions", async () => {
    const stripEcli = (xml: string) => xml.replace(/<ecli>[^<]*<\/ecli>/gu, "");

    const rangeVariants2026 = [
      "RV/7500368 - 7500372/2026",
      "RV/7500368-7500372/2026",
      "RV/7500368–7500372/2026",
      "RV/7500368 — 7500372/2026",
      "RV/7500368 bis 7500372/2026",
      "RV/7500368/2026 bis RV/7500372/2026",
      "RV/7500368/2026 - RV/7500372/2026",
    ] as const;

    for (const variant of rangeVariants2026) {
      expect(parseFindokDocketLine(variant)).toEqual({
        type: "range",
        prefix: "rv",
        first: "7500368",
        last: "7500372",
        year: "2026",
      });
    }

    // Same range with different spacing / dash / bis accepted in both directions.
    for (const [rowGz, xmlGz] of [
      ["RV/7500368 - 7500372/2026", "RV/7500368-7500372/2026"],
      ["RV/7500368-7500372/2026", "RV/7500368 - 7500372/2026"],
      ["RV/7500368 bis 7500372/2026", "RV/7500368–7500372/2026"],
      ["RV/7500368–7500372/2026", "RV/7500368 bis 7500372/2026"],
    ] as const) {
      const ok = await buildFromFixtureXml({ gz: rowGz }, (xml) =>
        stripEcli(xml).replace(
          "<gz>RV/7500368/2026</gz>",
          () => `<gz>${xmlGz}</gz>`,
        ),
      );
      expect(ok.isListingOnly).not.toBe(true);
      expect(ok.fulltext).toBeTruthy();
    }

    // 2025 vs 2026 refused in both directions across dash, bis, and shared-year + list.
    for (const [rowGz, xmlGz] of [
      ["RV/7500368 - 7500372/2025", "RV/7500368 - 7500372/2026"],
      ["RV/7500368 - 7500372/2026", "RV/7500368 - 7500372/2025"],
      ["RV/7500368 bis 7500372/2025", "RV/7500368 bis 7500372/2026"],
      ["RV/7500368+7500372/2025", "RV/7500368+7500372/2026"],
      ["RV/7500368+7500372/2026", "RV/7500368+7500372/2025"],
      ["RV/7500370/2026", "RV/7500368 - 7500372/2026"],
      ["RV/7500368 - 7500372/2026", "RV/7500370/2026"],
    ] as const) {
      const refused = await buildFromFixtureXml({ gz: rowGz }, (xml) =>
        stripEcli(xml).replace(
          "<gz>RV/7500368/2026</gz>",
          () => `<gz>${xmlGz}</gz>`,
        ),
      );
      expect(refused).toMatchObject({
        isListingOnly: true,
        metadata: { detailStatus: "detail-identity-mismatch" },
      });
    }
  });

  it("handles UFS senate-letter dockets and suffix spacing without splitting inside one docket", async () => {
    const stripEcliAndStammnr = (xml: string) =>
      xml
        .replace(/<ecli>[^<]*<\/ecli>/gu, "")
        .replace(/<stammnr>[^<]*<\/stammnr>/gu, "");

    // Wrong UFS pairs must be refused in both directions (even without stammnr/ECLI).
    for (const [rowGz, xmlGz, expectedStatus] of [
      ["RV/0123 - W/02", "RV/0999 - W/02", "detail-identity-mismatch"],
      ["RV/0999 - W/02", "RV/0123 - W/02", "detail-identity-mismatch"],
      ["RV/0123 - W/02", "RV/0123 - W/03", "detail-identity-mismatch"],
      ["RV/0123 - W/03", "RV/0123 - W/02", "detail-identity-mismatch"],
      ["w/02", "RV/0123 - W/02", "detail-unreadable-docket"],
      ["RV/0123 - W/02", "w/02", "detail-unreadable-docket"],
    ] as const) {
      const refused = await buildFromFixtureXml({ gz: rowGz }, (xml) =>
        stripEcliAndStammnr(xml).replace(
          "<gz>RV/7500368/2026</gz>",
          () => `<gz>${xmlGz}</gz>`,
        ),
      );
      expect(refused).toMatchObject({
        isListingOnly: true,
        metadata: { detailStatus: expectedStatus },
      });
    }

    // Same UFS or suffixed docket with spacing around "-" must be accepted in both directions.
    for (const [rowGz, xmlGz] of [
      ["RV/0123-W/02", "RV/0123 - W/02"],
      ["RV/0123 - W/02", "RV/0123-W/02"],
      ["RV/7500368/2026-RS1", "RV/7500368/2026 - RS1"],
      ["RV/7500368/2026 - RS1", "RV/7500368/2026-RS1"],
    ] as const) {
      const accepted = await buildFromFixtureXml({ gz: rowGz }, (xml) =>
        stripEcliAndStammnr(xml).replace(
          "<gz>RV/7500368/2026</gz>",
          () => `<gz>${xmlGz}</gz>`,
        ),
      );
      expect(accepted.isListingOnly).not.toBe(true);
      expect(accepted.fulltext).toBeTruthy();
    }
  });

  it("refuses unreadable dockets by name, counts them via diagnostics, and preserves raw XML on an open listing-only row", async () => {
    const sink = getIngestionDiagnosticsSink();
    const warnSpy = spyOn(sink, "warn");
    try {
      for (const badGz of [
        "RV/7500368",
        "w/02",
        "RV/7500368 ua 7500372/2026",
        "RV/7500372 - 7500368/2026",
      ] as const) {
        expect(parseFindokDocketLine(badGz)).toEqual({
          type: "unreadable",
          raw: badGz,
        });
        const refused = await buildFromFixtureXml({}, (xml) =>
          xml
            .replace(/<ecli>[^<]*<\/ecli>/gu, "")
            .replace("<gz>RV/7500368/2026</gz>", () => `<gz>${badGz}</gz>`),
        );
        // Row stays open (listing-only, not full) and raw XML bytes are preserved for replay.
        expect(refused).toMatchObject({
          isListingOnly: true,
          metadata: { detailStatus: "detail-unreadable-docket" },
        });
        expect(refused.fulltext).toBeUndefined();
        expect(refused.sourceRaw).toBeTruthy();
        const decoded = decodeSourceRawEnvelope(refused.sourceRaw ?? "");
        expect(decoded?.["document-xml"]).toContain(`<gz>${badGz}</gz>`);
      }

      // Also check Segk-only XML with an unreadable listing row: refused before Segk short path.
      const segkOnlyXml =
        "<Segmente><Segment><Segk><stammnr>152257</stammnr><txt>Decision text</txt></Segk></Segment></Segmente>";
      const segkRefused = await buildFromFixtureXml(
        { gz: "RV/7500368" },
        () => segkOnlyXml,
      );
      expect(segkRefused).toMatchObject({
        isListingOnly: true,
        metadata: { detailStatus: "detail-unreadable-docket" },
      });
      expect(segkRefused.fulltext).toBeUndefined();

      const unreadableWarnings = warnSpy.mock.calls.filter(
        ([event, fields]) =>
          event === "case_law.ingestion.findok_detail_identity_mismatch" &&
          fields !== undefined &&
          Reflect.get(fields, "outcome") === "unreadable-docket",
      );
      expect(unreadableWarnings.length).toBe(5);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("handles strict docket parsing, identical unread lines as missing, customs senates, compact ranges, UFS lists, cross-year bis refusal, and miterledigt lists", async () => {
    const stripEcliAndStammnr = (xml: string) =>
      xml
        .replace(/<ecli>[^<]*<\/ecli>/gu, "")
        .replace(/<stammnr>[^<]*<\/stammnr>/gu, "");

    // Identical unread lines (including Astra's five lines and unknown forms)
    // are never positive proof on their own: they count as "missing", so
    // stammnr/ECLI/authority/day decide.
    for (const unread of [
      "SONDER-AZ/42/XYZ",
      "Seite / 1",
      "Datei/123.pdf",
      "BGBl I/42/2020",
      "W/02",
      "unbekannt/0",
    ] as const) {
      const noProof = await buildFromFixtureXml({ gz: unread }, (xml) =>
        stripEcliAndStammnr(xml).replace(
          "<gz>RV/7500368/2026</gz>",
          () => `<gz>${unread}</gz>`,
        ),
      );
      expect(noProof).toMatchObject({
        isListingOnly: true,
        metadata: { detailStatus: "detail-identity-missing" },
      });
      expect(noProof.fulltext).toBeUndefined();

      // With matching stammnr, accepted.
      const withStammnr = await buildFromFixtureXml({ gz: unread }, (xml) =>
        xml
          .replace(/<ecli>[^<]*<\/ecli>/gu, "")
          .replace("<gz>RV/7500368/2026</gz>", () => `<gz>${unread}</gz>`),
      );
      expect(withStammnr.isListingOnly).not.toBe(true);
      expect(withStammnr.fulltext).toBeTruthy();

      // With wrong stammnr, refused.
      const wrongStammnr = await buildFromFixtureXml({ gz: unread }, (xml) =>
        xml
          .replace(/<ecli>[^<]*<\/ecli>/gu, "")
          .replaceAll(
            "<stammnr>152257</stammnr>",
            () => "<stammnr>999999</stammnr>",
          )
          .replace("<gz>RV/7500368/2026</gz>", () => `<gz>${unread}</gz>`),
      );
      expect(wrongStammnr).toMatchObject({
        isListingOnly: true,
        metadata: { detailStatus: "detail-identity-mismatch" },
      });
    }

    // Identical unknown form with conflicting authority is still refused.
    const identicalWrongAuthority = await buildFromFixtureXml(
      { gz: "SONDER-AZ/42/XYZ" },
      (xml) =>
        stripEcliAndStammnr(xml)
          .replace(
            "<gz>RV/7500368/2026</gz>",
            () => "<gz>SONDER-AZ/42/XYZ</gz>",
          )
          .replace(
            "<behoerde>BFG</behoerde>",
            () => "<behoerde>UFS</behoerde>",
          ),
    );
    expect(identicalWrongAuthority).toMatchObject({
      isListingOnly: true,
      metadata: { detailStatus: "detail-identity-mismatch" },
    });

    // Customs senates (letter, digit, letter): accepted identically and with spacing; wrong senate/number refused.
    for (const zrv of [
      "ZRV/0200-Z3K/04",
      "ZRV/0226-Z2L/07",
      "ZRV/0525-Z1W/11",
    ] as const) {
      expect(parseFindokDocketLine(zrv)).toEqual({
        type: "list",
        dockets: [zrv.toLocaleLowerCase("de-AT")],
      });
      const ok = await buildFromFixtureXml({ gz: zrv }, (xml) =>
        stripEcliAndStammnr(xml).replace(
          "<gz>RV/7500368/2026</gz>",
          () => `<gz>${zrv.replace("-", " - ")}</gz>`,
        ),
      );
      expect(ok.isListingOnly).not.toBe(true);
      expect(ok.fulltext).toBeTruthy();
    }
    for (const [rowGz, xmlGz] of [
      ["ZRV/0200-Z3K/04", "ZRV/0200-Z1W/04"],
      ["ZRV/0059-Z3K/04", "ZRV/0060-Z3K/04"],
    ] as const) {
      const refused = await buildFromFixtureXml({ gz: rowGz }, (xml) =>
        stripEcliAndStammnr(xml).replace(
          "<gz>RV/7500368/2026</gz>",
          () => `<gz>${xmlGz}</gz>`,
        ),
      );
      expect(refused).toMatchObject({
        isListingOnly: true,
        metadata: { detailStatus: "detail-identity-mismatch" },
      });
    }

    // Cross-year range ("bis") is unreadable (never a list) and refused against a valid range in both directions.
    expect(
      parseFindokDocketLine("RV/7500368/2026 bis RV/7500372/2025"),
    ).toEqual({
      type: "unreadable",
      raw: "RV/7500368/2026 bis RV/7500372/2025",
    });
    for (const [rowGz, xmlGz] of [
      ["RV/7500368/2026 bis RV/7500372/2025", "RV/7500368-7500372/2026"],
      ["RV/7500368-7500372/2026", "RV/7500368/2026 bis RV/7500372/2025"],
    ] as const) {
      const refused = await buildFromFixtureXml({ gz: rowGz }, (xml) =>
        stripEcliAndStammnr(xml).replace(
          "<gz>RV/7500368/2026</gz>",
          () => `<gz>${xmlGz}</gz>`,
        ),
      );
      expect(refused).toMatchObject({
        isListingOnly: true,
        metadata: { detailStatus: "detail-unreadable-docket" },
      });
    }

    // Compact range & spaced UFS list stay accepted on replay and across spacing variants.
    expect(parseFindokDocketLine("RV/7500368/2026-RV/7500372/2026")).toEqual({
      type: "range",
      prefix: "rv",
      first: "7500368",
      last: "7500372",
      year: "2026",
    });
    expect(parseFindokDocketLine("RV/0123 - W/02, RV/0124 - W/02")).toEqual({
      type: "list",
      dockets: ["rv/0123-w/02", "rv/0124-w/02"],
    });
    for (const [rowGz, xmlGz] of [
      ["RV/7500368/2026-RV/7500372/2026", "RV/7500368 - 7500372/2026"],
      ["RV/0123 - W/02, RV/0124 - W/02", "RV/0123-W/02, RV/0124-W/02"],
    ] as const) {
      const ok = await buildFromFixtureXml({ gz: rowGz }, (xml) =>
        stripEcliAndStammnr(xml).replace(
          "<gz>RV/7500368/2026</gz>",
          () => `<gz>${xmlGz}</gz>`,
        ),
      );
      expect(ok.isListingOnly).not.toBe(true);
      expect(ok.fulltext).toBeTruthy();
    }

    // "miterledigt" list of two whole dockets: single docket accepted, secondary-only overlap refused.
    expect(
      parseFindokDocketLine("RV/2914-W/09, miterledigt RV/2915-W/09"),
    ).toEqual({
      type: "list",
      dockets: ["rv/2914-w/09", "rv/2915-w/09"],
    });
    const miterledigtOk = await buildFromFixtureXml(
      { gz: "RV/2914-W/09" },
      (xml) =>
        stripEcliAndStammnr(xml).replace(
          "<gz>RV/7500368/2026</gz>",
          () => "<gz>RV/2914-W/09, miterledigt RV/2915-W/09</gz>",
        ),
    );
    expect(miterledigtOk.isListingOnly).not.toBe(true);
    expect(miterledigtOk.fulltext).toBeTruthy();

    // Rule 2 (list vs list): only a secondary docket in common must be refused in both directions;
    // same dockets in reversed order must be accepted.
    for (const [rowGz, xmlGz] of [
      [
        "RV/2914-W/09, miterledigt RV/2915-W/09",
        "RV/7777-W/09, miterledigt RV/2915-W/09",
      ],
      [
        "RV/7777-W/09, miterledigt RV/2915-W/09",
        "RV/2914-W/09, miterledigt RV/2915-W/09",
      ],
    ] as const) {
      const refused = await buildFromFixtureXml({ gz: rowGz }, (xml) =>
        stripEcliAndStammnr(xml).replace(
          "<gz>RV/7500368/2026</gz>",
          () => `<gz>${xmlGz}</gz>`,
        ),
      );
      expect(refused).toMatchObject({
        isListingOnly: true,
        metadata: { detailStatus: "detail-identity-mismatch" },
      });
    }
    const reorderedListOk = await buildFromFixtureXml(
      { gz: "RV/2914-W/09, miterledigt RV/2915-W/09" },
      (xml) =>
        stripEcliAndStammnr(xml).replace(
          "<gz>RV/7500368/2026</gz>",
          () => "<gz>RV/2915-W/09, RV/2914-W/09</gz>",
        ),
    );
    expect(reorderedListOk.isListingOnly).not.toBe(true);
    expect(reorderedListOk.fulltext).toBeTruthy();

    // Rule 3 (range plus anything else in one line): unreadable, never promoted to first endpoint.
    expect(
      parseFindokDocketLine(
        "RV/7500368/2026 - RV/7500372/2025, RV/7500399/2026",
      ),
    ).toEqual({
      type: "unreadable",
      raw: "RV/7500368/2026 - RV/7500372/2025, RV/7500399/2026",
    });
    for (const [rowGz, xmlGz] of [
      [
        "RV/7500368/2026 - RV/7500372/2025, RV/7500399/2026",
        "RV/7500368-7500372/2026",
      ],
      [
        "RV/7500368-7500372/2026",
        "RV/7500368/2026 - RV/7500372/2025, RV/7500399/2026",
      ],
      ["RV/7500368-7500372/2026, RV/7500399/2026", "RV/7500368-7500372/2026"],
      [
        "RV/7500368-7500372/2026 und RV/7500399/2026",
        "RV/7500368-7500372/2026",
      ],
    ] as const) {
      const refused = await buildFromFixtureXml({ gz: rowGz }, (xml) =>
        stripEcliAndStammnr(xml).replace(
          "<gz>RV/7500368/2026</gz>",
          () => `<gz>${xmlGz}</gz>`,
        ),
      );
      expect(refused).toMatchObject({
        isListingOnly: true,
        metadata: { detailStatus: "detail-unreadable-docket" },
      });
    }

    // Rule 1 (placeholder identical lines): "unbekannt", "k.A.", "-" on both sides
    // are treated as missing docket, never positive proof without stammnr.
    for (const placeholder of ["unbekannt", "k.A.", "-"] as const) {
      const noProof = await buildFromFixtureXml({ gz: placeholder }, (xml) =>
        stripEcliAndStammnr(xml).replace(
          "<gz>RV/7500368/2026</gz>",
          () => `<gz>${placeholder}</gz>`,
        ),
      );
      expect(noProof).toMatchObject({
        isListingOnly: true,
        metadata: { detailStatus: "detail-identity-missing" },
      });
      expect(noProof.fulltext).toBeUndefined();

      // With matching stammnr, the other proofs still decide (accepted).
      const withStammnr = await buildFromFixtureXml(
        { gz: placeholder },
        (xml) =>
          xml
            .replace(/<ecli>[^<]*<\/ecli>/gu, "")
            .replace(
              "<gz>RV/7500368/2026</gz>",
              () => `<gz>${placeholder}</gz>`,
            ),
      );
      expect(withStammnr.isListingOnly).not.toBe(true);
      expect(withStammnr.fulltext).toBeTruthy();
    }
  });

  it("refuses ten rows with identical unread lines ('unbekannt' and Astra's five lines) served one XML without stammnr (none complete)", async () => {
    const baseXml = (await xmlFixture())
      .replace(/<ecli>[^<]*<\/ecli>/gu, "")
      .replace(/<stammnr>[^<]*<\/stammnr>/gu, "");
    for (const line of [
      "unbekannt",
      "Seite / 1",
      "Datei/123.pdf",
      "BGBl I/42/2020",
      "W/02",
      "unbekannt/0",
    ] as const) {
      const sharedXml = baseXml.replace(
        "<gz>RV/7500368/2026</gz>",
        () => `<gz>${line}</gz>`,
      );
      const manifestRows = Array.from({ length: 10 }, (_, idx) => ({
        ...MANIFEST_ITEM,
        dokumentId: `c68202a0-55e4-4dea-9e93-971f0b71ae${String(idx + 10).padStart(2, "0")}`,
        stammNr: 152_257 + idx,
        pathZip: `99/${152_257 + idx}/${152_257 + idx}.zip`,
        pathPdf: `99/${152_257 + idx}/${152_257 + idx}.1.pdf`,
        gz: line,
      }));
      const manifest = parseFindokManifest(
        "bfg",
        JSON.stringify({
          generierungsdatum: "07.08.2026 06:16",
          data: manifestRows,
        }),
      );
      for (const item of manifest.items) {
        const decision = assembleAtFindokDecision(
          { collection: "bfg", item },
          { documentXml: sharedXml },
        );
        expect(decision).toMatchObject({
          isListingOnly: true,
          metadata: { detailStatus: "detail-identity-missing" },
        });
        expect(decision.fulltext).toBeUndefined();
      }
    }
  });

  it("matches docket ranges only when both sides state the same ranges", async () => {
    const one = "RV/7500368-7500372/2026";
    const other = "RV/7500398-7500399/2026";
    const buildWithXmlDockets = async (xmlDockets: readonly string[]) =>
      await buildFromFixtureXml({ gz: one }, (xml) =>
        xml
          .replace(/<ecli>[^<]*<\/ecli>/gu, "")
          .replace(/<stammnr>[^<]*<\/stammnr>/gu, "")
          .replace("<gz>RV/7500368/2026</gz>", () =>
            xmlDockets.map((gz) => `<gz>${gz}</gz>`).join(""),
          ),
      );

    const same = await buildWithXmlDockets([one]);
    expect(same.isListingOnly).not.toBe(true);
    expect(same.fulltext).toBeTruthy();

    for (const xmlDockets of [
      [one, other],
      [other, one],
    ]) {
      expect(await buildWithXmlDockets(xmlDockets)).toMatchObject({
        isListingOnly: true,
        metadata: { detailStatus: "detail-identity-mismatch" },
      });
    }
  });

  it("reads a long docket list and refuses a line over the limit unparsed", () => {
    const dockets = Array.from(
      { length: 100 },
      (_, index) => `rv/${7_500_000 + index}/2026`,
    );
    expect(parseFindokDocketLine(dockets.join(", ").toUpperCase())).toEqual({
      type: "list",
      dockets,
    });

    // Parsed, this line would read as one docket: only the limit refuses it.
    const padded = `RV/7500368/2026${" ".repeat(2000)}`;
    expect(parseFindokDocketLine(padded)).toEqual({
      type: "unreadable",
      raw: padded,
    });
    const spaced = `RV/${"1 ".repeat(32_000)}/2026`;
    expect(parseFindokDocketLine(spaced)).toEqual({
      type: "unreadable",
      raw: spaced,
    });
  });

  it("treats unknown docket prefixes as neutral with a counted warning and accepts every known prefix", async () => {
    const baseXml = await xmlFixture();
    const stripEcliAndStammnr = (xml: string) =>
      xml
        .replace(/<ecli>[^<]*<\/ecli>/gu, "")
        .replace(/<stammnr>[^<]*<\/stammnr>/gu, "");

    // All five known prefixes prove identity without stammnr and emit no unknown-prefix warning.
    const knownLines = [
      "RV/7500368/2026",
      "FSRV/0012-L/05",
      "ZRV/0200-Z3K/04",
      "VH/7100001/2020",
      "RS/7100001/2020",
    ] as const;
    const knownWarnSpy = spyOn(getIngestionDiagnosticsSink(), "warn");
    try {
      for (const gz of knownLines) {
        const parsed = parseFindokDocketLine(gz);
        expect(parsed).toEqual({
          type: "list",
          dockets: [gz.toLocaleLowerCase("de-AT")],
        });
        const ok = await buildFromFixtureXml({ gz }, (xml) =>
          stripEcliAndStammnr(xml).replace(
            "<gz>RV/7500368/2026</gz>",
            () => `<gz>${gz}</gz>`,
          ),
        );
        expect(ok.isListingOnly).not.toBe(true);
        expect(ok.fulltext).toBeTruthy();
      }
      const unexpectedUnknownWarnings = knownWarnSpy.mock.calls.filter(
        ([event]) =>
          event === "case_law.ingestion.findok_unknown_docket_prefix",
      );
      expect(unexpectedUnknownWarnings).toHaveLength(0);
    } finally {
      knownWarnSpy.mockRestore();
    }

    // Five unknown-prefix lines are never proof on their own (neutral like unread
    // when identical), pass with matching stammnr, fail with wrong stammnr, and
    // emit a counted warning.
    const unknownLines = [
      "EU/952/2013",
      "VO/952/2013",
      "I/42/2020",
      "Nr/42/2020",
      "Akt/1/2020",
    ] as const;
    const unknownWarnSpy = spyOn(getIngestionDiagnosticsSink(), "warn");
    try {
      for (const gz of unknownLines) {
        expect(parseFindokDocketLine(gz)).toEqual({
          type: "unreadable",
          raw: gz,
        });
        const sharedXml = stripEcliAndStammnr(baseXml).replace(
          "<gz>RV/7500368/2026</gz>",
          () => `<gz>${gz}</gz>`,
        );
        const manifestRows = Array.from({ length: 10 }, (_, idx) => ({
          ...MANIFEST_ITEM,
          dokumentId: `d68202a0-55e4-4dea-9e93-971f0b71ae${String(idx + 10).padStart(2, "0")}`,
          stammNr: 152_257 + idx,
          pathZip: `99/${152_257 + idx}/${152_257 + idx}.zip`,
          pathPdf: `99/${152_257 + idx}/${152_257 + idx}.1.pdf`,
          gz,
        }));
        const manifest = parseFindokManifest(
          "bfg",
          JSON.stringify({
            generierungsdatum: "07.08.2026 06:16",
            data: manifestRows,
          }),
        );
        for (const item of manifest.items) {
          const decision = assembleAtFindokDecision(
            { collection: "bfg", item },
            { documentXml: sharedXml },
          );
          expect(decision).toMatchObject({
            isListingOnly: true,
            metadata: { detailStatus: "detail-identity-missing" },
          });
          expect(decision.fulltext).toBeUndefined();
        }

        // With matching stammnr: accepted (and warning still emitted).
        const withStammnr = await buildFromFixtureXml({ gz }, (xml) =>
          xml
            .replace(/<ecli>[^<]*<\/ecli>/gu, "")
            .replace("<gz>RV/7500368/2026</gz>", () => `<gz>${gz}</gz>`),
        );
        expect(withStammnr.isListingOnly).not.toBe(true);
        expect(withStammnr.fulltext).toBeTruthy();

        // With wrong stammnr: refused.
        const wrongStammnr = await buildFromFixtureXml({ gz }, (xml) =>
          xml
            .replace(/<ecli>[^<]*<\/ecli>/gu, "")
            .replaceAll(
              "<stammnr>152257</stammnr>",
              () => "<stammnr>999999</stammnr>",
            )
            .replace("<gz>RV/7500368/2026</gz>", () => `<gz>${gz}</gz>`),
        );
        expect(wrongStammnr).toMatchObject({
          isListingOnly: true,
          metadata: { detailStatus: "detail-identity-mismatch" },
        });
      }
      const unknownPrefixWarnings = unknownWarnSpy.mock.calls.filter(
        ([event]) =>
          event === "case_law.ingestion.findok_unknown_docket_prefix",
      );
      expect(unknownPrefixWarnings.length).toBeGreaterThanOrEqual(
        unknownLines.length,
      );
    } finally {
      unknownWarnSpy.mockRestore();
    }
  });

  it("stops on the first page when a changed form makes all ten rows unreadable, and stays bounded on pages with fewer than ten", async () => {
    const baseXml = (await xmlFixture()).replace(/<ecli>[^<]*<\/ecli>/gu, "");
    const buildPageForCount = async (count: number) => {
      const manifestRows = Array.from({ length: count }, (_, idx) => ({
        ...MANIFEST_ITEM,
        dokumentId: `b68202a0-55e4-4dea-9e93-971f0b71ae${String(idx + 10).padStart(2, "0")}`,
        stammNr: 152_257 + idx,
        pathZip: `99/${152_257 + idx}/${152_257 + idx}.zip`,
        pathPdf: `99/${152_257 + idx}/${152_257 + idx}.1.pdf`,
        gz: `RV/${7_500_368 + idx}/2026`,
      }));
      const manifestBytes = Bun.gzipSync(
        new TextEncoder().encode(
          JSON.stringify({
            generierungsdatum: "07.08.2026 06:16",
            data: manifestRows,
          }),
        ),
      );
      const zips = new Map<string, Uint8Array>();
      for (const row of manifestRows) {
        const archive = new ZipArchive();
        const xml = baseXml
          .replaceAll(
            "<stammnr>152257</stammnr>",
            () => `<stammnr>${row.stammNr}</stammnr>`,
          )
          .replace("<gz>RV/7500368/2026</gz>", () => "<gz>RV/7500368</gz>");
        archive.set(`Gesamt/${row.stammNr}.Entscheidungstext.xml`, xml);
        zips.set(row.pathZip, await archive.generate({ compression: "store" }));
      }
      const adapter = createAtFindokAdapter({
        now: () => new Date("2026-08-07T08:00:00Z"),
        sleep: async () => await Promise.resolve(),
        request: async (url) => {
          const urlText = String(url);
          if (urlText.endsWith("bestandsliste-bfg.gz")) {
            return await Promise.resolve({
              type: "present",
              value: new Response(manifestBytes, { status: 200 }),
            });
          }
          const match = /iwg\/(.+)$/u.exec(urlText);
          const bytes =
            match?.[1] === undefined ? undefined : zips.get(match[1]);
          if (bytes === undefined) {
            return await Promise.resolve({
              type: "absent",
              evidence: "http-404",
            });
          }
          return await Promise.resolve({
            type: "present",
            value: new Response(bytes, { status: 200 }),
          });
        },
      });
      return (await adapter.fetchPage(null, {})).unwrap();
    };

    // A changed form over the whole list (11 rows, page size 10) stops on the first page.
    const firstPage = await buildPageForCount(11);
    expect(firstPage.decisions).toHaveLength(10);
    expect(firstPage.nextCursor).not.toBeNull();
    for (const decision of firstPage.decisions) {
      expect(decision.isListingOnly).toBe(true);
      expect(decision.metadata).toMatchObject({
        detailStatus: "detail-unreadable-docket",
      });
      expect(decision.identityFailure).toEqual({
        reason: "detail-unreadable-docket",
        slice: "2026-bfg",
      });
      expect(decision.sourceRaw).toBeTruthy();
    }
    const plannedTen = planIdentityFailures(firstPage.decisions);
    expect(plannedTen.stop).toBe(true);
    expect(plannedTen.ready).toHaveLength(0);
    expect(plannedTen.held).toHaveLength(10);
    expect(plannedTen.unsettled).toHaveLength(10);
    for (const failure of plannedTen.unsettled) {
      expect(failure).toMatchObject({
        kind: ITEM_BUILD_FAILURE_KIND.IDENTITY_UNPROVED,
        reason: "detail-unreadable-docket",
        rewalk: { fromSlice: "2026-bfg", toSlice: "2026-bfg" },
      });
    }

    // A short page (< 10 rows, e.g. last page) stays held/unsettled without stopping.
    const shortPage = await buildPageForCount(9);
    expect(shortPage.decisions).toHaveLength(9);
    const plannedNine = planIdentityFailures(shortPage.decisions);
    expect(plannedNine.stop).toBe(false);
    expect(plannedNine.held).toHaveLength(9);
    expect(plannedNine.unsettled).toHaveLength(9);
  });

  it("never produces a wrong match across a 55 x 55 (3,025-pair) matrix through the real matcher", async () => {
    const baseXml = await xmlFixture();
    const xmlNoEcliNoStammnr = baseXml
      .replace(/<ecli>[^<]*<\/ecli>/gu, "")
      .replace(/<stammnr>[^<]*<\/stammnr>/gu, "");
    const xmlNoEcliWithStammnr = baseXml.replace(/<ecli>[^<]*<\/ecli>/gu, "");

    const spellings = [
      // Single BFG & real dockets (6)
      "RV/7500368/2026",
      "RV / 7500368 / 2026",
      "RV/7500368/2025",
      "RV/7500369/2026",
      "RV/2100288/2018",
      "RV/2100968/2026",
      // Suffix spacing variants (4)
      "RV/7500368/2026-RS1",
      "RV/7500368/2026 - RS1",
      "RV/7500368/2026-RS2",
      "RV/7500369/2026 - RS1",
      // UFS & customs senate variants (8)
      "RV/0123-W/02",
      "RV/0123 - W/02",
      "RV/0999 - W/02",
      "RV/0123 - W/03",
      "ZRV/0200-Z3K/04",
      "ZRV/0200 - Z3K/04",
      "ZRV/0200-Z1W/04",
      "ZRV/0226-Z2L/07",
      // Ranges 2026 & 2025 with dash, long dash, compact dash, bis (10)
      "RV/7500368 - 7500372/2026",
      "RV/7500368-7500372/2026",
      "RV/7500368–7500372/2026",
      "RV/7500368 — 7500372/2026",
      "RV/7500368 bis 7500372/2026",
      "RV/7500368/2026 bis RV/7500372/2026",
      "RV/7500368/2026-RV/7500372/2026",
      "RV/7500368 - 7500372/2025",
      "RV/7500368-7500372/2025",
      "RV/7500368 bis 7500372/2025",
      // Middle / outside range singles (2)
      "RV/7500370/2026",
      "RV/7500372/2026",
      // Shared-year lists (6)
      "RV/7500368+7500369/2026",
      "RV/7500368 + 7500369/2026",
      "RV/7500368, 7500369/2026",
      "RV/7500368 und 7500369/2026",
      "RV/7500368+7500369/2025",
      "RV/7500368+7500372/2025",
      // Whole-docket joined lists, miterledigt & trailing ua (10)
      "RV/7500368/2026 + RV/7500369/2026",
      "RV/7500368/2026 und RV/7500369/2026",
      "RV/7500368/2026, RV/7500369/2026",
      "RV/7500368/2026; RV/7500369/2026",
      "RV/7500368/2026 ua",
      "RV/7500368/2026 u.a.",
      "RV/0123 - W/02, RV/0124 - W/02",
      "RV/2914-W/09, miterledigt RV/2915-W/09",
      "RV/7500368/2025 + RV/7500372/2025",
      "RV/7500370/2026 + RV/7500371/2026",
      // Unreadable / fragments / placeholders (9 — all non-empty so all 3,025 pairs run through the matcher)
      "w/02",
      "RV/7500368",
      "7500372/2025",
      "RV/7500368 ua 7500372/2025",
      "RV/7500368/2026 bis RV/7500372/2025",
      "RV/7500372 - 7500368/2026",
      "RV/7500368/2026 - RV/7500372/2025, RV/7500399/2026",
      "unbekannt",
      "k.A.",
    ] as const;
    expect(spellings.length).toBe(55);

    // Empty XML <gz></gz> counts as "missing": refused without stammnr, accepted with matching stammnr.
    const emptyXmlNoStammnr = await buildFromFixtureXml({}, () =>
      xmlNoEcliNoStammnr.replace("<gz>RV/7500368/2026</gz>", () => "<gz></gz>"),
    );
    expect(emptyXmlNoStammnr.isListingOnly).toBe(true);
    const emptyXmlWithStammnr = await buildFromFixtureXml({}, () =>
      xmlNoEcliWithStammnr.replace(
        "<gz>RV/7500368/2026</gz>",
        () => "<gz></gz>",
      ),
    );
    expect(emptyXmlWithStammnr.isListingOnly).not.toBe(true);

    const parsed = spellings.map((value) => parseFindokDocketLine(value));
    const itemBySpelling = spellings.map((gz) => {
      const manifest = parseFindokManifest(
        "bfg",
        JSON.stringify({
          generierungsdatum: "07.08.2026 06:16",
          data: [{ ...MANIFEST_ITEM, gz }],
        }),
      );
      return manifest.items.at(0) ?? null;
    });
    const xmlBySpelling = spellings.map((gz) =>
      xmlNoEcliNoStammnr.replace(
        "<gz>RV/7500368/2026</gz>",
        () => `<gz>${gz}</gz>`,
      ),
    );

    let checkedPairs = 0;
    let acceptedPairs = 0;
    let refusedPairs = 0;
    for (let leftIndex = 0; leftIndex < spellings.length; leftIndex += 1) {
      const item = itemBySpelling[leftIndex];
      const left = parsed[leftIndex];
      if (left === undefined) {
        continue;
      }
      for (let rightIndex = 0; rightIndex < spellings.length; rightIndex += 1) {
        const right = parsed[rightIndex];
        const documentXml = xmlBySpelling[rightIndex];
        if (right === undefined || documentXml === undefined) {
          continue;
        }
        if (item?.type !== "document") {
          continue;
        }
        checkedPairs += 1;
        const decision = assembleAtFindokDecision(
          { collection: "bfg", item },
          { documentXml },
        );
        const accepted = decision.isListingOnly !== true;
        if (accepted) {
          acceptedPairs += 1;
          // Every accepted pair through the real matcher must be read by the
          // strict parser on both sides and agree as:
          // (a) identical (prefix, first, last, year) range, or
          // (b) 1-vs-list/range membership or equal list sets.
          expect(left.type).not.toBe("unreadable");
          expect(right.type).not.toBe("unreadable");
          if (left.type === "range" && right.type === "range") {
            expect(left).toEqual(right);
          } else if (
            left.type !== "unreadable" &&
            right.type !== "unreadable"
          ) {
            const leftSet = new Set(
              left.type === "list"
                ? left.dockets
                : [
                    `${left.prefix}/${left.first}/${left.year}`,
                    `${left.prefix}/${left.last}/${left.year}`,
                  ],
            );
            const rightSet = new Set(
              right.type === "list"
                ? right.dockets
                : [
                    `${right.prefix}/${right.first}/${right.year}`,
                    `${right.prefix}/${right.last}/${right.year}`,
                  ],
            );
            const validSetMatch =
              leftSet.size === 1 || rightSet.size === 1
                ? [...leftSet].every((t) => rightSet.has(t)) ||
                  [...rightSet].every((t) => leftSet.has(t))
                : leftSet.size === rightSet.size &&
                  [...leftSet].every((t) => rightSet.has(t));
            expect(validSetMatch).toBe(true);
          }
        } else {
          refusedPairs += 1;
        }
      }
    }
    expect(checkedPairs).toBe(3025);
    expect(acceptedPairs).toBeGreaterThan(0);
    // Goes red immediately if the comparison ever always agrees.
    expect(refusedPairs).toBeGreaterThan(2000);
  });

  it("emits no ast_content_lost event for powers, raised note signs, or lowered signs, and keeps reporting real losses", async () => {
    const baseXml = await xmlFixture();
    const item = parseFindokManifest(
      "bfg",
      JSON.stringify({
        generierungsdatum: "07.08.2026 06:16",
        data: [MANIFEST_ITEM],
      }),
    ).items.at(0);
    if (item?.type !== "document") {
      panic("Expected Findok document manifest item");
    }
    const withParagraph = (xhtml: string): string => {
      const escaped = Bun.escapeHTML(xhtml);
      const updated = baseXml.replace(
        "&lt;/body&gt;",
        () => `${escaped}&lt;/body&gt;`,
      );
      expect(updated).not.toBe(baseXml);
      return updated;
    };
    const errorSpy = spyOn(getIngestionDiagnosticsSink(), "error");
    try {
      for (const [label, xhtml, expectedText] of [
        ["a power", "<p>Wert 10<sup>6</sup> Euro</p>", "Wert 10^6 Euro"],
        [
          "a negative power",
          "<p>Wert 10<sup>-3</sup> Euro</p>",
          "Wert 10^-3 Euro",
        ],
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
          "a caret the document itself prints",
          "<p>Wert 10^6 Euro</p>",
          "Wert 10^6 Euro",
        ],
      ] as const) {
        errorSpy.mockClear();
        const decision = assembleAtFindokDecision(
          { collection: "bfg", item },
          { documentXml: withParagraph(xhtml) },
        );
        expect(decision.fulltext, label).toContain(expectedText);
        expect(decision.metadata["textFidelity"], label).toBeUndefined();
        expect(
          errorSpy.mock.calls.filter(([event]) => event === AST_CONTENT_LOST),
          label,
        ).toEqual([]);
      }

      for (const [label, xhtml, expected] of [
        [
          "a lost digit of the power",
          "<p>Wert 10<sup><template>6</template></sup> Euro</p>",
          { status: "mismatch", missingChars: 1, extraChars: 0 },
        ],
        [
          "10^6 stored as 106 (printed caret lost)",
          "<p>Wert 10<template>^</template>6 Euro</p>",
          { status: "mismatch", missingChars: 1, extraChars: 0 },
        ],
        [
          "a lost word beside a power",
          "<p>Wert 10<sup>6</sup> <template>Euro</template> gezahlt</p>",
          { status: "mismatch", missingChars: 4, extraChars: 0 },
        ],
      ] as const) {
        errorSpy.mockClear();
        const decision = assembleAtFindokDecision(
          { collection: "bfg", item },
          { documentXml: withParagraph(xhtml) },
        );
        expect(decision.metadata["textFidelity"], label).toMatchObject(
          expected,
        );
        const lostCalls = errorSpy.mock.calls.filter(
          ([event]) => event === AST_CONTENT_LOST,
        );
        expect(lostCalls, label).toHaveLength(1);
        expect(lostCalls[0]?.[1], label).toMatchObject({
          codes: "TEXT_FIDELITY_MISMATCH",
          fidelity: expected.status,
          missingChars: expected.missingChars,
          extraChars: expected.extraChars,
        });
      }
    } finally {
      errorSpy.mockRestore();
    }
  });

  // The expected values were written down from the reader before the fidelity
  // check read projected blocks: the check must never rewrite what is stored.
  it.each([
    {
      file: "at-findok-bfg-2026.xml",
      row: {},
      expected: {
        characters: 500,
        spacesBeforeLineBreak: 0,
        fulltext:
          "5ca70a7ce880df22464d593dd458bcbdf386fa1e069981702525715ec1887cb0",
        sections:
          "b19fbf6692156ea729bbf10e6b4508e4c7a7ba339c7c1872ee4026cb2042bdfd",
        documentAst:
          "7f120f49533a6de8940b867d7cd593f58e38c2dec82d75c54b1b42f9a6cd229f",
        anchors:
          "9104ddcc926e7a92e865c89ff6eebab8e69481bf0ff4a10cf67c4aaabe57fdc0",
      },
    },
    {
      file: "at-findok-bfg-umbrueche.xml",
      row: {
        stammNr: 125_328,
        appdat: "13.08.2019",
        pathZip: "125/125328/125328.zip",
        pathPdf: "125/125328/125328.1.pdf",
        gz: "RV/2100288/2018",
        dokumentId: "2dcc2361-fff7-4d02-8f65-70e46cc21004",
      },
      expected: {
        characters: 68_597,
        spacesBeforeLineBreak: 3,
        fulltext:
          "c90f636841bf265c9d55c03d3d12c94fe44931f68e850da06a490d0ea7d4b873",
        sections:
          "c21c33c34be972eb057ec3f7d7e5612ce08e9731f5b80374d9a36581f5406fdf",
        documentAst:
          "085eb0dce092638e509fe8375bdbc344c96479d4df7adcbed7420a1972cc82b4",
        anchors:
          "e14e1bca2cd1b3a7b73d3ed560e881354a890340a633243db4bf5032aa4fdf00",
      },
    },
    {
      file: "at-findok-152649.zip",
      row: {
        stammNr: 152_649,
        appdat: "10.09.2026",
        pathZip: "152/152649/152649.zip",
        pathPdf: "152/152649/152649.1.pdf",
        gz: "RV/2100968/2026",
        dokumentId: "ffa6f670-dc36-42cc-ae37-52683327a048",
      },
      expected: {
        characters: 4851,
        spacesBeforeLineBreak: 0,
        fulltext:
          "5c63a0bc880967f1d2e0222ef0b2460590411c4e25913e8dc971859b42be63fe",
        sections:
          "f5a12cf19b5579cbae211fccc8d9e69e215fd7d890e2194bb2c9f0483b2a680b",
        documentAst:
          "97c532a8ae7af0a41893ec0c54db9f44c6877e92e910ce06faff1d6ce214bae1",
        anchors:
          "f4813b56214d98585e9cbd777cd3db0cd505d14801a167439d34c34095fe7f9a",
      },
    },
  ])(
    "stores the same full text, sections, AST and anchors for $file",
    async ({ file, row, expected }) => {
      const captured = Bun.file(
        new URL(`../parsers/__fixtures__/${file}`, import.meta.url),
      );
      const documentXml = file.endsWith(".zip")
        ? await (
            await loadDocxArchive(await captured.bytes(), {
              maxEntries: 20,
              maxEntryBytes: 4_000_000,
              maxTotalBytes: 4_000_000,
            })
          ).readEntryString("Gesamt/152649.Entscheidungstext.xml")
        : await captured.text();
      const item = parseFindokManifest(
        "bfg",
        JSON.stringify({
          generierungsdatum: "18.09.2026 06:17",
          data: [{ ...MANIFEST_ITEM, ...row }],
        }),
      ).items.at(0);
      if (item === undefined || documentXml === null) {
        panic("the captured Findok decision is incomplete");
      }
      const { documentAst, fulltext, metadata, sections } =
        assembleAtFindokDecision({ collection: "bfg", item }, { documentXml });
      if (fulltext === undefined) {
        panic("the captured Findok decision was not read");
      }
      expect(metadata["textFidelity"]).toBeUndefined();
      expect({
        characters: fulltext.length,
        spacesBeforeLineBreak: fulltext.match(/ \n/gu)?.length ?? 0,
        fulltext: sha256Hex(fulltext),
        sections: sha256Hex(JSON.stringify(sections)),
        documentAst: sha256Hex(JSON.stringify(documentAst)),
        anchors: sha256Hex(
          JSON.stringify(documentAst.blocks.map(({ anchorId }) => anchorId)),
        ),
      }).toEqual(expected);
    },
  );
});
