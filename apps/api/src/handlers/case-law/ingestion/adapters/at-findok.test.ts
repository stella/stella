import { panic } from "better-result";
import { describe, expect, it } from "bun:test";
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
import {
  decodeSourceRawEnvelope,
  PUBLISHER_REQUEST,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { ITEM_BUILD_FAILURE_KIND } from "@stll/case-law-ingestion-core/item-build-failure";
import { listFindokDocumentFields } from "@stll/case-law-parsers/at-findok";
import { ZipArchive } from "@stll/docx-core/zip";
import { assertProperty, propertyTestTimeout } from "@stll/property-testing";

import {
  assembleAtFindokDecision,
  atFindokNextSlice,
  atFindokPreviousSlice,
  createAtFindokAdapter,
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
        "<Segmente><Segment><Grundk><behoerde>Ω</behoerde><doktyptxt>H</doktyptxt><gz>H2</gz><stammnr>42</stammnr><gid>H3</gid><appdat>02.01.2014</appdat><appdatbis>31.12.2014</appdatbis><fachaus_erf>Ω</fachaus_erf><vgesamt_erf>Γ</vgesamt_erf></Grundk><Segk><ngesamt>§ 9</ngesamt><txtascii>Ω</txtascii></Segk></Segment></Segmente>";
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
                    behoerde: { values: [{ text: "Ω" }] },
                    doktyptxt: { values: [{ text: "H" }] },
                    gz: { values: [{ text: "H2" }] },
                    stammnr: { values: [{ text: "42" }] },
                    gid: { values: [{ text: "H3" }] },
                    appdat: { values: [{ text: "02.01.2014" }] },
                    appdatbis: { values: [{ text: "31.12.2014" }] },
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
    const envelope = (value: string) =>
      `<Grundk><betreff>${value}</betreff><ecli>${value}</ecli><gid>${value}</gid><appdatbis>${value}</appdatbis><av_veroeffentlicht>${value}</av_veroeffentlicht><erstfass>${value}</erstfass><fsgnr>${value}</fsgnr><lastchangedat>${value}</lastchangedat><vadat>${value}</vadat><uebersex_net>${value}</uebersex_net></Grundk>`;
    for (const text of [
      "",
      "<Segk><txt><![CDATA[<body><p>Fiscal decision.</p></body>]]></txt></Segk>",
    ]) {
      const documentXml = `<Segmente><Segment>${envelope(" ")}${envelope("A")}${envelope("B")}${text}</Segment></Segmente>`;
      const decision = assembleAtFindokDecision(
        { collection: "bfg", item },
        { documentXml },
      );
      expect(decision.isListingOnly === true).toBe(text === "");
      expect(decision).toMatchObject({
        ecli: "A",
        textFields: { summary: { type: "present", text: "A" } },
        metadata: {
          ecli: "A",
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
            : "<Segmente><Segk><txt>&lt;p&gt;Decision&lt;/p&gt;</txt></Segk></Segmente>",
        headnote:
          origin === "headnote"
            ? invalid
            : "<Segmente><Segk><txtascii>Sentence</txtascii></Segk></Segmente>",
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
        "<Segmente><Segk><txt>&lt;p&gt;Decision paragraph.&lt;/p&gt;</txt></Segk></Segmente>";
      const headnote =
        "<Segmente><Segk><txtascii>Sentence</txtascii></Segk></Segmente>";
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
      `<Segmente><Grundk><extra>X</extra><vgesamt_erf_sub><vgesamt_erf id="42">R</vgesamt_erf><vgesamt_erf id="43">S</vgesamt_erf></vgesamt_erf_sub><extra/></Grundk><Segk><newField>Y</newField>${body}</Segk></Segmente>`;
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
        { name: "Segk", parent: 0 },
        { name: "newField", parent: 7, text: { runs: [{ value: "Y" }] } },
        { name: field, parent: 7, attributes: [{ name: "lang", value: "de" }] },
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
        fc.asyncProperty(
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
              nested = `<${node.name}${node.attribute}>${node.before}${nested}${node.after}</${node.name}>`;
            }
            const xml = `<Segmente${attrs[1]}><Grundk></Grundk><Grundk${attrs[2]}><extra xmlns="urn:one" xmlns:q="urn:two"><q:code>Ω</q:code>${nested}<q:code xmlns:q="urn:three">three</q:code><q:code>two</q:code></extra><matbez_erf_sub></matbez_erf_sub><vgesamt_erf_sub${attrs[3]}><vgesamt_erf${attrs[4]}>R</vgesamt_erf></vgesamt_erf_sub></Grundk><Segk><txt${attrs[5]}>&lt;p&gt;Decision paragraph.&lt;/p&gt;</txt><txtascii>Sentence</txtascii></Segk></Segmente>`;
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
            : "<Segmente><Segk><txt>&lt;p&gt;Decision&lt;/p&gt;</txt></Segk></Segmente>",
        headnote:
          origin === "headnote"
            ? overBudget
            : "<Segmente><Segk><txtascii>Sentence</txtascii></Segk></Segmente>",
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
        "<Segmente><Segk><txtascii>Sentence</txtascii></Segk></Segmente>",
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
        const xml = `<Segmente>${"<Segk/>".repeat(count)}</Segmente>`;
        const headnote =
          "<Segmente><Segk><txtascii>Sentence</txtascii></Segk></Segmente>";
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
        fc.asyncProperty(fc.integer({ min: 1, max: 128 }), check),
      );
    },
    propertyTestTimeout(60_000),
  );

  const metadataXml =
    "<Segmente><Segment><Grundk><betreff>Fiscal subject</betreff><ecli>ECLI:AT:BFG:2026:TEST.1</ecli><gid>V42</gid><appdatbis>31.12.2026</appdatbis><fachaus_erf>Ω</fachaus_erf><vgesamt_erf>R</vgesamt_erf></Grundk></Segment></Segmente>";
  const sentenceXml =
    "<Segmente><Segment><Grundk><fachaus_erf>Ω</fachaus_erf></Grundk><Segk><txtascii>Γ</txtascii></Segk></Segment></Segmente>";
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
          ecli: "ECLI:AT:BFG:2026:TEST.1",
          textFields: { summary: { type: "present", text: "Fiscal subject" } },
          metadata: {
            ecli: "ECLI:AT:BFG:2026:TEST.1",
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
});
