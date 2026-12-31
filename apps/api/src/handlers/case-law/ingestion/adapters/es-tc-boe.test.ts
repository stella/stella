import { panic } from "better-result";
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import * as fc from "fast-check";
import * as v from "valibot";

import {
  provisionCitationSchema,
  provisionCitationText,
} from "@stll/api-contract/provision-citation";
import { esTcBoeAdapter } from "@stll/case-law-adapters/es-tc-boe";
import {
  decodeSourceRawEnvelope,
  type IngestionResult,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { getIngestionUserAgent } from "@stll/case-law-ingestion-core/ingestion-user-agent-hook";
import { assertProperty } from "@stll/property-testing";

import { withProvisionQuotations } from "@/api/handlers/case-law/decisions/provision-quotations";
import { planUnreadItems } from "@/api/handlers/case-law/ingestion/pipeline/unread-items";
import { censusCapabilityFor } from "@/api/lib/case-law/completeness-census-capabilities";
import {
  DECISION_TARGET,
  MAX_QUOTATIONS,
} from "@/api/lib/case-law/provision-quotations";
import { DECISION_READER_PROSE_BYTES } from "@/api/lib/case-law/reader-text-fields";
import {
  ES_TC_BOE_HTML,
  ES_TC_BOE_LISTING,
  ES_TC_BOE_ROBOTS,
  ES_TC_BOE_SUMMARY,
} from "@/api/tests/helpers/case-law-enrolled-fixtures";
import { withTestFetch } from "@/api/tests/helpers/test-fetch";
import { asFetchMock } from "@/api/tests/helpers/test-tool-set";

const originalSleep = Bun.sleep;
let testClockMs = Date.parse("2026-01-01T00:00:00Z");
beforeEach(() => {
  // Advance past the 24h robots.txt cache TTL so each test starts with a clean fetch.
  testClockMs += 48 * 60 * 60 * 1000;
  setSystemTime(new Date(testClockMs));
  Bun.sleep = async () => {
    // All BOE responses are local fixtures, so no publisher cooldown is needed.
  };
});
afterEach(() => {
  setSystemTime();
  Bun.sleep = originalSleep;
});

const day = "2025-07-14";
const robotsUrl = "https://www.boe.es/robots.txt";
const summary = "https://www.boe.es/datosabiertos/api/boe/sumario/20250714";
const robotsResponse = (body: string = ES_TC_BOE_ROBOTS) =>
  new Response(body, {
    headers: {
      "Content-Type": "text/plain",
      "Content-Length": String(Buffer.byteLength(body)),
    },
  });
const replay = async (
  decision: IngestionResult,
  sourceDocumentId = decision.sourceDocumentId,
) =>
  await esTcBoeAdapter.reparseStoredRaw?.({
    raw: new TextEncoder().encode(decision.sourceRaw),
    contentType: decision.sourceRawContentType ?? null,
    sourceDocumentId: sourceDocumentId ?? null,
    caseNumber: decision.caseNumber,
    language: decision.language,
    court: decision.court,
    decisionType: decision.decisionType ?? null,
    decisionDate: decision.decisionDate ?? null,
    ecli: decision.ecli ?? null,
    sourceUrl: decision.sourceUrl ?? null,
    documentUrl: decision.documentUrl ?? null,
    metadata: decision.metadata,
  });

const crawl = async (detail: Response, robots: Response = robotsResponse()) =>
  await withTestFetch(
    asFetchMock(async (input: string | URL | Request) => {
      const address = input instanceof Request ? input.url : String(input);
      if (address === robotsUrl) {
        return await Promise.resolve(robots);
      }
      if (address === summary) {
        return await Promise.resolve(Response.json(ES_TC_BOE_SUMMARY));
      }
      if (address === ES_TC_BOE_LISTING.item.url_html) {
        return await Promise.resolve(detail);
      }
      return panic("Unexpected BOE request");
    }),
    async () => await esTcBoeAdapter.fetchPage(day, {}),
  );

test("a daily BOE issue reproduces the same decision offline, including the final vote and all formats", async () => {
  const page = (
    await crawl(
      new Response(ES_TC_BOE_HTML, {
        headers: { "Content-Type": "text/html" },
      }),
    )
  ).unwrap();
  expect(page.nextCursor).toBe("2025-07-15");
  expect(page.decisions).toHaveLength(1);
  const decision = page.decisions.at(0) ?? panic("Expected a BOE decision");
  expect(decision).toMatchObject({
    sourceDocumentId: "BOE-A-2025-301",
    court: "Tribunal Constitucional",
    country: "ESP",
    decisionDate: "2025-06-09",
    ecli: "ECLI:ES:TC:2025:77",
    metadata: {
      issueId: "BOE-S-2025-168",
      votes: [{ role: "unknown", headingBlockId: "b5", bodyBlockIds: ["b6"] }],
      coverage: {
        hjOnlyOrders: {
          type: "gap:out-of-scope",
          reason: "not-published-in-boe-supplement",
        },
      },
      provisionStatus: "gap:unverified",
      provisionCitations: [
        { type: "parsed", text: "Art. 14 CE" },
        { type: "parsed", text: "Ley Orgánica 2/1979" },
      ],
      sourceAttribution: {
        publisher: "Agencia Estatal Boletín Oficial del Estado",
        licence: "AEBOE-IV.2",
        adaptation: { type: "adapted" },
      },
      htmlUrl: ES_TC_BOE_LISTING.item.url_html,
      xmlUrl: ES_TC_BOE_LISTING.item.url_xml,
      pdfUrl: ES_TC_BOE_LISTING.item.url_pdf.texto,
    },
  });
  expect(decision.fulltext).toEndWith("Discrepo de la fundamentación.");
  expect(decodeSourceRawEnvelope(decision.sourceRaw ?? "")?.["detail"]).toBe(
    ES_TC_BOE_HTML,
  );
  const parsed = await replay(decision);
  expect(parsed).toEqual({ type: "parsed", result: decision });
  expect((await replay(decision, "BOE-A-2025-999"))?.type).toBe("rejected");
});

test("mixed BOE citations preserve order after assembly, replay and read with linear metadata", async () => {
  await assertProperty(
    "mixed BOE citations preserve order after assembly, replay and read with linear metadata",
    fc.property(
      fc.oneof(fc.constantFrom(1, 2), fc.integer({ min: 3, max: 80 })),
      fc.constantFrom("🔎", "N\u0303", "prue\u001fba"),
      fc.constantFrom("; sigue", "</p><p>sigue"),
      async (count, prefix, boundary) => {
        const lead = "art. 24, párrs. I y II CE. ";
        const clause = `${lead.repeat(count)}Continúa.`;
        const first = "art. 14 CE";
        const last = "Ley 7/2020";
        const html = ES_TC_BOE_HTML.replace(
          "Art. 14 CE y Ley Orgánica 2/1979",
          () =>
            `${first}; ${prefix} <img alt="Nota" title="1"> ${clause}${boundary}; ${last}`,
        );
        const page = (
          await crawl(
            new Response(html, {
              headers: { "Content-Type": "text/html" },
            }),
          )
        ).unwrap();
        const decision = page.decisions.at(0) ?? panic("Expected BOE detail");
        const replayed = await replay(decision);
        if (replayed?.type !== "parsed") {
          panic("Expected BOE replay");
        }
        for (const { fulltext, metadata } of [decision, replayed.result]) {
          const text = fulltext ?? panic("Expected BOE text");
          const start = text.indexOf(clause);
          expect(start).toBeGreaterThan(0);
          const clauseEnd = start + clause.length;
          const expected = Array.from({ length: count }, (_, index) => ({
            type: "unverified",
            leadStart: start + index * lead.length,
            clauseEnd,
          }));
          const citationList = v.array(provisionCitationSchema);
          const citations = v.parse(
            citationList,
            metadata["provisionCitations"],
          );
          expect(citations).toEqual(
            v.parse(citationList, [
              { type: "parsed", text: first },
              ...expected,
              { type: "parsed", text: last },
            ]),
          );
          const originals = [
            first,
            ...expected.map((_, index) => clause.slice(index * lead.length)),
            last,
          ];
          expect(
            citations.map((citation) => provisionCitationText(citation, text)),
          ).toEqual(
            originals.map((quotation) => ({ status: "quoted", quotation })),
          );
          const read = await withProvisionQuotations({
            metadata,
            readFulltext: async () =>
              await Promise.resolve({ type: "text" as const, text }),
          });
          const visible = originals.slice(0, MAX_QUOTATIONS);
          expect(read.metadata).not.toHaveProperty("provisionCitations");
          expect(read.metadata).toHaveProperty(
            "provisionMentions",
            metadata["provisionMentions"],
          );
          expect(read.provisionQuotations).toEqual({
            items: visible.map((quotation) => ({
              target: DECISION_TARGET,
              quotation,
            })),
            quoted: visible.length,
            omitted: originals.length - visible.length,
            unavailable: 0,
          });
          // Bound the entire persisted metadata, including any extra copies.
          expect(JSON.stringify(metadata).length).toBeLessThan(
            4096 + 256 * count,
          );
        }
      },
    ),
  );
});

test("BOE act offsets survive omission of the previous oversized quotation", async () => {
  const act = "Ley 7/2020";
  const clause = `art. 24 CE, ${"x".repeat(DECISION_READER_PROSE_BYTES)}`;
  const html = ES_TC_BOE_HTML.replace(
    "Art. 14 CE y Ley Orgánica 2/1979",
    () => `${clause}; ${act}`,
  );
  const page = (
    await crawl(
      new Response(html, { headers: { "Content-Type": "text/html" } }),
    )
  ).unwrap();
  const decision = page.decisions.at(0) ?? panic("Expected BOE detail");
  const replayed = await replay(decision);
  if (replayed?.type !== "parsed") {
    panic("Expected BOE replay");
  }
  const { metadata, fulltext } = replayed.result;
  const text = fulltext ?? panic("Expected BOE text");
  const read = await withProvisionQuotations({
    metadata,
    readFulltext: async () =>
      await Promise.resolve({ type: "text" as const, text }),
  });
  expect(read.provisionQuotations).toMatchObject({
    items: [{ target: DECISION_TARGET, quotation: act }],
    quoted: 1,
    omitted: 1,
  });
  const start = text.indexOf(act);
  expect(start).toBeGreaterThan(DECISION_READER_PROSE_BYTES);
  expect(read.metadata["provisionMentions"]).toEqual([
    {
      type: "gap:unverified",
      spanKind: "clause",
      work: "CE",
      start: text.indexOf(clause),
      end: text.indexOf(clause) + clause.length,
    },
    { type: "act", start, end: start + act.length },
  ]);
});

test.each([
  "del Auto 1/2024 (BOE-A-2024-71)",
  "de las Sentencias 1/2024 (BOE-A-2024-71)",
  "de la Sentencia 3/2024 (BOE-A-2024-71)",
  "en la Sentencia 3/2024 (BOE-A-2024-71)",
  "a la Sentencia 3/2024 (Ref. BOE-A-2024-71)",
  "al Auto 1/2024 (BOE-A-2024-71)",
])(
  "PDF-only BOE correction notices retain %s and subsequent targets through replay",
  async (caption) => {
    const { item } = ES_TC_BOE_LISTING;
    const result = await withTestFetch(
      asFetchMock(async (input: string | URL | Request) => {
        const address = input instanceof Request ? input.url : String(input);
        if (address === robotsUrl) {
          return await Promise.resolve(robotsResponse());
        }
        return panic("Unexpected BOE request for PDF-only item");
      }),
      async () =>
        await esTcBoeAdapter.reconciliation.buildDecision({
          ...ES_TC_BOE_LISTING,
          item: {
            identificador: item.identificador,
            titulo: `Corrección de errores ${caption} y 2/2024 (BOE-A-2024-72), que cita la Sentencia 9/2024 (BOE-A-2024-90)`,
            url_pdf: item.url_pdf,
          },
        }),
    );
    if (result.type !== "built") {
      panic("Expected a PDF-only BOE notice");
    }
    expect(result.decision).toMatchObject({
      sourceDocumentId: item.identificador,
      isListingOnly: true,
      metadata: {
        correctsBoeIds: ["BOE-A-2024-71", "BOE-A-2024-72"],
        referencedBoeIds: ["BOE-A-2024-71", "BOE-A-2024-72", "BOE-A-2024-90"],
      },
    });
    expect(await replay(result.decision)).toEqual({
      type: "parsed",
      result: result.decision,
    });
  },
);

const decisionHeading = "Sentencia 1/2024, de 13 de febrero de 2024";
const noticeHeading =
  "Corrección de errores de la Sentencia 1/2024 (BOE-A-2024-71)";
const buildWithHeadings = async ({
  id = ES_TC_BOE_LISTING.item.identificador,
  listingTitle,
  html,
}: {
  id?: string;
  listingTitle: string;
  html: string;
}) => {
  const { item } = ES_TC_BOE_LISTING;
  const replaceId = (url: string) => url.replace(item.identificador, () => id);
  const result = await withTestFetch(
    asFetchMock(async (input: string | URL | Request) => {
      const address = input instanceof Request ? input.url : String(input);
      if (address === robotsUrl) {
        return robotsResponse();
      }
      return new Response(html, { headers: { "Content-Type": "text/html" } });
    }),
    async () =>
      await esTcBoeAdapter.reconciliation.buildDecision({
        ...ES_TC_BOE_LISTING,
        item: {
          ...item,
          titulo: listingTitle,
          identificador: id,
          url_html: replaceId(item.url_html),
          url_xml: replaceId(item.url_xml),
          url_pdf: { ...item.url_pdf, texto: replaceId(item.url_pdf.texto) },
        },
      }),
  );
  if (result.type !== "built") {
    return panic("Expected a BOE publication");
  }
  return result.decision;
};

test("BOE analysis preserves both correction hops and the independent backlink through replay", async () => {
  const listingTitle = "Corrección de errores de la Sentencia 1/2024";
  const chain = ["BOE-T-2025-55", "BOE-A-2025-301", "BOE-A-2025-302"] as const;
  const { item } = ES_TC_BOE_LISTING;
  for (const [previous, id, next] of [
    [chain[0], chain[1], chain[2]],
    [chain[1], chain[2], undefined],
  ] as const) {
    const backlink = next
      ? `<div class="refpost-wrapper"><ul><li>Corrección de errores en ${next}</li></ul></div>`
      : "";
    const html = ES_TC_BOE_HTML.replace(item.titulo, () => listingTitle)
      .replace(item.identificador, () => id)
      .replace(
        "</ul>",
        () =>
          `<li><a href="/buscar/doc.php?id=${previous}">Corrige la corrección de errores</a></li></ul>${backlink}`,
      );
    const decision = await buildWithHeadings({ id, listingTitle, html });
    expect(decision.sourceDocumentId).toBe(id);
    expect(decision.metadata).toMatchObject({
      listingTitle,
      title: listingTitle,
      correctsBoeIds: [previous],
      correctedByBoeIds: next ? [next] : [],
    });
    expect(decision.metadata["targetConflict"]).toBeUndefined();
    expect(await replay(decision)).toEqual({
      type: "parsed",
      result: decision,
    });
  }
});

test("conflicting BOE targets suppress only forward links through replay", async () => {
  const detailTitle = noticeHeading.replace("BOE-A-2024-71", "BOE-A-2024-72");
  const decision = await buildWithHeadings({
    listingTitle: noticeHeading,
    html: ES_TC_BOE_HTML.replace(
      ES_TC_BOE_LISTING.item.titulo,
      () => detailTitle,
    ).replace(
      "</ul>",
      '</ul><div class="refpost-wrapper"><ul><li>Corrección de errores en BOE-A-2025-302</li></ul></div>',
    ),
  });
  expect(decision.metadata).toMatchObject({
    publicationRole: { type: "correction" },
    targetConflict: {
      type: "target-conflict",
      listingBoeIds: ["BOE-A-2024-71"],
      detailBoeIds: ["BOE-A-2024-72"],
    },
    correctsBoeIds: [],
    correctedByBoeIds: ["BOE-A-2025-302"],
    referencedBoeIds: ["BOE-A-2024-72", "BOE-A-2025-302", "BOE-A-2024-71"],
  });
  expect(await replay(decision)).toEqual({ type: "parsed", result: decision });
});

test.each([decisionHeading, "Corrección de errores de la Sentencia 1/2024"])(
  "later-panel notice lists survive replay and stop before incidental prose for %s",
  async (listingTitle) => {
    const html = ES_TC_BOE_HTML.replace(
      "</ul>",
      `</ul><div class="refpost-wrapper"><ul>
      <li>Correcciones de errores en BOE (Ref. BOE-A-2025-123) y (Ref. BOE-A-2025-124), véase (Ref. BOE-A-2025-125)</li>
      </ul></div>`,
    );
    const decision = await buildWithHeadings({ listingTitle, html });
    expect(decision.metadata).toMatchObject({
      correctsBoeIds: [],
      correctedByBoeIds: ["BOE-A-2025-123", "BOE-A-2025-124"],
      referencedBoeIds: ["BOE-A-2025-123", "BOE-A-2025-124", "BOE-A-2025-125"],
    });
    expect(await replay(decision)).toEqual({
      type: "parsed",
      result: decision,
    });
  },
);

test.each([
  { listingTitle: noticeHeading, detailTitle: decisionHeading },
  { listingTitle: decisionHeading, detailTitle: noticeHeading },
])(
  "conflicting BOE headings keep only explicit later links through replay for $listingTitle",
  async ({ listingTitle, detailTitle }) => {
    const { item } = ES_TC_BOE_LISTING;
    const html = ES_TC_BOE_HTML.replace(item.titulo, () => detailTitle)
      .replace(
        "Otorgar el amparo.",
        "Corrige la Sentencia 2/2024 (BOE-A-2024-72).",
      )
      .replace(
        "</ul>",
        `<li>Corrección de errores en BOE-A-2025-124</li></ul>
        <div class="refpost-wrapper"><ul><li>Corrección de errores en BOE-A-2025-123</li></ul></div>`,
      );
    const decision = await buildWithHeadings({ listingTitle, html });
    expect(decision).toMatchObject({
      caseNumber: item.identificador,
      caseNumberIsPlaceholder: true,
      decisionType: "otro",
      documentAst: {
        metadata: { caseNumber: null, decisionDate: null, ecli: null },
      },
      metadata: {
        publicationRole: { type: "role-conflict", listingTitle, detailTitle },
        correctsBoeIds: [],
        correctedByBoeIds: ["BOE-A-2025-123"],
      },
    });
    expect(decision.ecli).toBeUndefined();
    expect(decision.decisionDate).toBeUndefined();
    expect(decision.metadata["referencedBoeIds"]).toEqual(
      expect.arrayContaining([
        "BOE-A-2024-71",
        "BOE-A-2024-72",
        "BOE-A-2025-123",
        "BOE-A-2025-124",
      ]),
    );
    expect(await replay(decision)).toEqual({
      type: "parsed",
      result: decision,
    });
  },
);

test("BOE retains an undescribed image in place and preserves its source only in raw HTML", async () => {
  const html = ES_TC_BOE_HTML.replace(
    "Otorgar el amparo.",
    'Antes<img src="/figura.png">Después',
  );
  const page = (
    await crawl(
      new Response(html, { headers: { "Content-Type": "text/html" } }),
    )
  ).unwrap();
  const decision = page.decisions.at(0) ?? panic("Expected BOE detail");
  expect(decision.fulltext).toContain("Antes\uFFFCDespués");
  expect(decision.fulltext).not.toContain("/figura.png");
  expect(decodeSourceRawEnvelope(decision.sourceRaw ?? "")?.["detail"]).toBe(
    html,
  );
  expect(await replay(decision)).toEqual({ type: "parsed", result: decision });
});

test("a withdrawn BOE detail keeps its exact listing while a mismatched detail stays unread", async () => {
  const missing = (await crawl(new Response(null, { status: 410 }))).unwrap();
  expect(missing.decisions).toMatchObject([
    {
      isListingOnly: true,
      sourceDocumentId: ES_TC_BOE_LISTING.item.identificador,
      metadata: {
        listedOnlyReason: "detail-unavailable",
        sourceAttribution: { adaptation: { type: "unmodified" } },
      },
    },
  ]);
  const mismatch = (
    await crawl(
      new Response(ES_TC_BOE_HTML.replace("BOE-A-2025-301", "BOE-A-2025-444"), {
        headers: { "Content-Type": "text/html" },
      }),
    )
  ).unwrap();
  expect(mismatch.decisions).toHaveLength(0);
  expect(mismatch.unreadItems).toMatchObject([
    {
      listing: { sourceDocumentId: "BOE-A-2025-301" },
      outcome: { type: "unavailable" },
    },
  ]);
});

test("an unchanged listing remains eligible for HTML-only correction additions and removals", async () => {
  const { reconciliation } = esTcBoeAdapter;
  const { metadataKey, values } = reconciliation.recheckHeld;
  const id = "BOE-A-2025-302";
  const corrected = ES_TC_BOE_HTML.replace(
    "</ul>",
    () =>
      `<li>CORRECCIÓN de errores (Ref. <a href="/buscar/doc.php?id=${id}">${id}</a>).</li></ul>`,
  );
  const build = async (html: string) => {
    const result = await withTestFetch(
      asFetchMock(async (input: string | URL | Request) => {
        const address = input instanceof Request ? input.url : String(input);
        if (address === robotsUrl) {
          return robotsResponse();
        }
        return new Response(html, { headers: { "Content-Type": "text/html" } });
      }),
      async () => await reconciliation.buildDecision(ES_TC_BOE_LISTING),
    );
    if (result.type !== "built") {
      return panic("Expected a complete BOE item");
    }
    const { decision } = result;
    expect(decision.metadata).toMatchObject({ [metadataKey]: values[0] });
    expect(decision.sourceDocumentId).toBe(
      ES_TC_BOE_LISTING.item.identificador,
    );
    return decision;
  };
  const initial = await build(ES_TC_BOE_HTML);
  const added = await build(corrected);
  const removed = await build(ES_TC_BOE_HTML);
  expect(initial.metadata["correctedByBoeIds"]).toEqual([]);
  expect(added.metadata).toMatchObject({ correctedByBoeIds: [id] });
  expect(added.rawHash).not.toBe(initial.rawHash);
  expect(removed.metadata["correctedByBoeIds"]).toEqual([]);
  expect(removed.rawHash).toBe(initial.rawHash);
  expect((await replay(added))?.type).toBe("parsed");
});

test("enumerating supplement issues establishes neither annual totals nor complete court coverage", () => {
  expect(censusCapabilityFor(esTcBoeAdapter.key)).toMatchObject({
    type: "listing-enumerated",
    scopeStatus: "partial-publisher",
    annualTotal: { type: "unknown", reason: "incomplete-enumeration" },
  });
});

test("a normal BOE issue reads one summary per day and an oversized issue advances bounded chunks", async () => {
  const makeIssue = (count: number) => {
    const issue = structuredClone(ES_TC_BOE_SUMMARY);
    const items =
      issue.data.sumario.diario
        .at(0)
        ?.seccion.at(0)
        ?.departamento.texto.epigrafe.at(0)?.item ??
      panic("Missing supplement");
    const original = items.pop() ?? panic("Missing BOE item");
    const ids = Array.from(
      { length: count },
      (_, index) => `BOE-A-2025-${301 + index}`,
    );
    for (const id of ids) {
      const replaceId = (url: string) =>
        url.replace(original.identificador, () => id);
      items.push({
        ...original,
        identificador: id,
        url_html: replaceId(original.url_html),
        url_xml: replaceId(original.url_xml),
        url_pdf: {
          ...original.url_pdf,
          texto: replaceId(original.url_pdf.texto),
        },
      });
    }
    return { issue, items, original, ids };
  };

  // Normal 5-item day: exactly 1 summary fetch for all 5 items.
  const normal = makeIssue(5);
  let normalSummaryFetches = 0;
  await withTestFetch(
    asFetchMock(async (input: string | URL | Request) => {
      const address = input instanceof Request ? input.url : String(input);
      if (address === robotsUrl) {
        return await Promise.resolve(robotsResponse());
      }
      if (address === summary) {
        normalSummaryFetches++;
        return await Promise.resolve(Response.json(normal.issue));
      }
      const id =
        new URL(address).searchParams.get("id") ??
        panic("Missing detail identifier");
      return await Promise.resolve(
        new Response(
          ES_TC_BOE_HTML.replaceAll(normal.original.identificador, () => id),
          { headers: { "Content-Type": "text/html" } },
        ),
      );
    }),
    async () => {
      const page = (await esTcBoeAdapter.fetchPage(day, {})).unwrap();
      expect(page.decisions.map((record) => record.sourceDocumentId)).toEqual(
        normal.ids,
      );
      expect(page.nextCursor).toBe("2025-07-15");
    },
  );
  expect(normalSummaryFetches).toBe(1);

  // Oversized 101-item issue: bounded chunks (25 per run = 5 summaries), surviving reorder & removal.
  const oversized = makeIssue(101);
  const deadline =
    esTcBoeAdapter.pageTimeoutMs ?? panic("Missing BOE page deadline");
  expect(
    oversized.ids.length * esTcBoeAdapter.minRequestIntervalMs,
  ).toBeGreaterThan(deadline);
  expect(esTcBoeAdapter.maxSyncPages).toBe(1);
  const reads: string[] = [];
  let oversizedSummaries = 0;
  await withTestFetch(
    asFetchMock(async (input: string | URL | Request) => {
      const address = input instanceof Request ? input.url : String(input);
      if (address === robotsUrl) {
        return await Promise.resolve(robotsResponse());
      }
      if (address === summary) {
        oversizedSummaries++;
        oversized.items.reverse();
        return await Promise.resolve(Response.json(oversized.issue));
      }
      const id =
        new URL(address).searchParams.get("id") ??
        panic("Missing detail identifier");
      reads.push(id);
      return await Promise.resolve(
        new Response(
          ES_TC_BOE_HTML.replaceAll(oversized.original.identificador, () => id),
          { headers: { "Content-Type": "text/html" } },
        ),
      );
    }),
    async () => {
      let cursor = day;
      let cycles = 0;
      while (cursor !== "2025-07-15") {
        const page = (await esTcBoeAdapter.fetchPage(cursor, {})).unwrap();
        cycles++;
        expect(page.decisions.length).toBeLessThanOrEqual(25);
        cursor = page.nextCursor ?? panic("Expected BOE resume cursor");
        // Removal of an already-stored item cannot rewind the walk.
        if (cycles === 1) {
          oversized.items.pop();
        }
      }
      expect(cycles).toBe(5);
    },
  );
  expect(oversizedSummaries).toBe(5);
  expect(reads).toEqual(oversized.ids);
});

test("BOE robots.txt per-document disallows withhold items without requesting detail or PDF", async () => {
  const disallowedHtmlRules = [
    `${ES_TC_BOE_ROBOTS}Disallow: /diario_boe/txt.php?id=BOE-A-2025-301\n`,
    `${ES_TC_BOE_ROBOTS}Disallow: /*BOE-A-2025-301$\n`,
  ];
  for (const rules of disallowedHtmlRules) {
    testClockMs += 48 * 60 * 60 * 1000;
    setSystemTime(new Date(testClockMs));
    let detailRequested = false;
    const page = (
      await withTestFetch(
        asFetchMock(async (input: string | URL | Request) => {
          const address = input instanceof Request ? input.url : String(input);
          if (address === robotsUrl) {
            return await Promise.resolve(robotsResponse(rules));
          }
          if (address === summary) {
            return await Promise.resolve(Response.json(ES_TC_BOE_SUMMARY));
          }
          detailRequested = true;
          return panic("Disallowed BOE detail must never be requested");
        }),
        async () => await esTcBoeAdapter.fetchPage(day, {}),
      )
    ).unwrap();
    expect(detailRequested).toBe(false);
    expect(page.unreadItems).toEqual([]);
    expect(page.decisions).toMatchObject([
      {
        isListingOnly: true,
        sourceDocumentId: ES_TC_BOE_LISTING.item.identificador,
        caseNumber: "77/2025",
        decisionType: "sentencia",
        decisionDate: "2025-06-09",
        sourceUrl: ES_TC_BOE_LISTING.item.url_html,
        documentUrl: ES_TC_BOE_LISTING.item.url_pdf.texto,
        metadata: {
          issueId: ES_TC_BOE_LISTING.issueId,
          publicationDate: ES_TC_BOE_LISTING.date,
          listingTitle: ES_TC_BOE_LISTING.item.titulo,
          listedOnlyReason: "robots-disallowed",
          coverage: { text: "gap:publisher-withheld" },
          sourceAttribution: { adaptation: { type: "unmodified" } },
        },
      },
    ]);
    const withheld = page.decisions.at(0) ?? panic("Expected withheld row");
    expect(await replay(withheld)).toEqual({
      type: "parsed",
      result: withheld,
    });
  }

  // A blocked PDF alone or an Allow-overridden HTML path must NOT withhold an allowed HTML page.
  testClockMs += 48 * 60 * 60 * 1000;
  setSystemTime(new Date(testClockMs));
  const allowOverrideRules = [
    ES_TC_BOE_ROBOTS.trimEnd(),
    "Disallow: /*BOE-A-2025-301$",
    "Disallow: /*BOE-A-2025-301.pdf",
    "Allow: /diario_boe/txt.php?id=BOE-A-2025-301",
    "",
  ].join("\n");
  const allowedPage = (
    await crawl(
      new Response(ES_TC_BOE_HTML, {
        headers: { "Content-Type": "text/html" },
      }),
      robotsResponse(allowOverrideRules),
    )
  ).unwrap();
  expect(allowedPage.decisions).toHaveLength(1);
  expect(allowedPage.decisions.at(0)?.isListingOnly).toBeUndefined();
  expect(allowedPage.decisions.at(0)?.fulltext).toContain("Otorgar el amparo.");

  // A PDF-only listing whose PDF is blocked in robots.txt is withheld.
  testClockMs += 48 * 60 * 60 * 1000;
  setSystemTime(new Date(testClockMs));
  const {
    url_html: _html,
    url_xml: _xml,
    ...pdfOnlyItem
  } = ES_TC_BOE_LISTING.item;
  const pdfWithheld = await withTestFetch(
    asFetchMock(async (input: string | URL | Request) => {
      const address = input instanceof Request ? input.url : String(input);
      if (address === robotsUrl) {
        return await Promise.resolve(
          robotsResponse(`${ES_TC_BOE_ROBOTS}Disallow: /*BOE-A-2025-301.pdf\n`),
        );
      }
      return panic("Unexpected request for blocked PDF-only item");
    }),
    async () =>
      await esTcBoeAdapter.reconciliation.buildDecision({
        ...ES_TC_BOE_LISTING,
        item: pdfOnlyItem,
      }),
  );
  expect(pdfWithheld).toMatchObject({
    type: "built",
    decision: {
      isListingOnly: true,
      metadata: {
        listedOnlyReason: "robots-disallowed",
        coverage: { text: "gap:publisher-withheld" },
      },
    },
  });
});

test("unreadable, partial, mismatched-length, challenge or disallowed-API robots.txt stops the source", async () => {
  for (const badRobots of [
    new Response(null, { status: 503 }),
    new Response(null, { status: 404 }),
    new Response(ES_TC_BOE_ROBOTS, {
      status: 206,
      headers: { "Content-Type": "text/plain" },
    }),
    new Response(ES_TC_BOE_ROBOTS.slice(0, 100), {
      headers: {
        "Content-Type": "text/plain",
        "Content-Length": String(ES_TC_BOE_ROBOTS.length),
      },
    }),
    new Response("<!DOCTYPE html><title>Error</title>", {
      headers: { "Content-Type": "text/html" },
    }),
    new Response(
      "User-agent: OtherBot\nDisallow: /diario_boe/txt.php?id=BOE-A-2025-301\n",
      { headers: { "Content-Type": "text/plain" } },
    ),
    new Response("User-agent: *\nDisallow: /diario_boe/xml.php?\n", {
      headers: { "Content-Type": "text/plain" },
    }),
    new Response(`${ES_TC_BOE_ROBOTS}Disall`, {
      headers: {
        "Content-Type": "text/plain",
        "Content-Length": String(
          Buffer.byteLength(`${ES_TC_BOE_ROBOTS}Disall`),
        ),
      },
    }),
    // Missing Content-Length on robots.txt must fail closed.
    new Response(ES_TC_BOE_ROBOTS, {
      headers: { "Content-Type": "text/plain" },
    }),
    // Compressed robots.txt despite Accept-Encoding: identity must fail closed.
    new Response(ES_TC_BOE_ROBOTS, {
      headers: {
        "Content-Type": "text/plain",
        "Content-Encoding": "gzip",
        "Content-Length": String(Buffer.byteLength(ES_TC_BOE_ROBOTS)),
      },
    }),
  ]) {
    testClockMs += 48 * 60 * 60 * 1000;
    setSystemTime(new Date(testClockMs));
    let summaryOrDetailRequested = false;
    const result = await withTestFetch(
      asFetchMock(async (input: string | URL | Request) => {
        const address = input instanceof Request ? input.url : String(input);
        if (address === robotsUrl) {
          return await Promise.resolve(badRobots);
        }
        summaryOrDetailRequested = true;
        return panic(
          "Summary or detail must not be requested when robots.txt fails",
        );
      }),
      async () => await esTcBoeAdapter.fetchPage(day, {}),
    );
    expect(summaryOrDetailRequested).toBe(false);
    expect(result.isErr()).toBe(true);
  }

  // A 200 HTML challenge page is graded as refusal/interstitial, not invalid-shape.
  testClockMs += 48 * 60 * 60 * 1000;
  setSystemTime(new Date(testClockMs));
  const challenge = await withTestFetch(
    asFetchMock(async (input: string | URL | Request) => {
      const address = input instanceof Request ? input.url : String(input);
      if (address === robotsUrl) {
        return await Promise.resolve(
          new Response(
            '<html><head><title>Just a moment...</title><script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script></head><body>Checking your browser</body></html>',
            { headers: { "Content-Type": "text/html" } },
          ),
        );
      }
      return panic("Summary must not be requested on challenge");
    }),
    async () => await esTcBoeAdapter.fetchPage(day, {}),
  );
  expect(challenge.isErr()).toBe(true);
  if (challenge.isErr()) {
    expect(challenge.error.stopKind).toBe("publisher_refusal");
  }

  // A robots.txt rule disallowing the daily summary API stops before requesting the summary.
  testClockMs += 48 * 60 * 60 * 1000;
  setSystemTime(new Date(testClockMs));
  let summaryRequested = false;
  const apiBlocked = await withTestFetch(
    asFetchMock(async (input: string | URL | Request) => {
      const address = input instanceof Request ? input.url : String(input);
      if (address === robotsUrl) {
        return await Promise.resolve(
          robotsResponse(
            `${ES_TC_BOE_ROBOTS}Disallow: /datosabiertos/api/boe/sumario/\n`,
          ),
        );
      }
      summaryRequested = true;
      return panic("Disallowed summary API must never be requested");
    }),
    async () => await esTcBoeAdapter.fetchPage(day, {}),
  );
  expect(summaryRequested).toBe(false);
  expect(apiBlocked.isErr()).toBe(true);
  if (apiBlocked.isErr()) {
    expect(apiBlocked.error.httpStatus).toBe(403);
    expect(apiBlocked.error.message).toContain("disallowed by robots.txt");
  }

  // A sharp >50% drop in document rules on refresh stops the source, and a
  // blanket Disallow: / with 1 ID must not reset the cached high baseline.
  testClockMs += 48 * 60 * 60 * 1000;
  setSystemTime(new Date(testClockMs));
  const largeRobots = [
    "User-agent: *",
    "Disallow: /diario_boe/xml.php?",
    ...Array.from(
      { length: 3200 },
      (_, index) =>
        `Disallow: /diario_boe/txt.php?id=BOE-A-2099-${20_000 + index}`,
    ),
    "",
  ].join("\n");
  const mediumRobots = [
    "User-agent: *",
    "Disallow: /diario_boe/xml.php?",
    ...Array.from(
      { length: 2000 },
      (_, index) =>
        `Disallow: /diario_boe/txt.php?id=BOE-A-2099-${20_000 + index}`,
    ),
    "",
  ].join("\n");
  const blanketWithOneId =
    "User-agent: *\nDisallow: /\nDisallow: /diario_boe/txt.php?id=BOE-A-2099-90001\n";
  const robotsBodies = {
    large: largeRobots,
    medium: mediumRobots,
    blanket: blanketWithOneId,
    small: ES_TC_BOE_ROBOTS,
  };
  let robotsPhase: keyof typeof robotsBodies = "large";
  await withTestFetch(
    asFetchMock(async (input: string | URL | Request) => {
      const address = input instanceof Request ? input.url : String(input);
      if (address === robotsUrl) {
        return await Promise.resolve(robotsResponse(robotsBodies[robotsPhase]));
      }
      if (address === summary) {
        return await Promise.resolve(Response.json(ES_TC_BOE_SUMMARY));
      }
      return await Promise.resolve(
        new Response(ES_TC_BOE_HTML, {
          headers: { "Content-Type": "text/html" },
        }),
      );
    }),
    async () => {
      expect((await esTcBoeAdapter.fetchPage(day, {})).isOk()).toBe(true);
      robotsPhase = "blanket";
      testClockMs += 25 * 60 * 60 * 1000;
      setSystemTime(new Date(testClockMs));
      expect((await esTcBoeAdapter.fetchPage(day, {})).isErr()).toBe(true);
      robotsPhase = "small";
      testClockMs += 25 * 60 * 60 * 1000;
      setSystemTime(new Date(testClockMs));
      const dropped = await esTcBoeAdapter.fetchPage(day, {});
      expect(dropped.isErr()).toBe(true);
      // Step baseline back to ES_TC_BOE_ROBOTS size so randomized later tests start cleanly.
      robotsPhase = "medium";
      testClockMs += 25 * 60 * 60 * 1000;
      setSystemTime(new Date(testClockMs));
      expect((await esTcBoeAdapter.fetchPage(day, {})).isOk()).toBe(true);
      robotsPhase = "small";
      testClockMs += 25 * 60 * 60 * 1000;
      setSystemTime(new Date(testClockMs));
      expect((await esTcBoeAdapter.fetchPage(day, {})).isOk()).toBe(true);
    },
  );
});

test("BOE batches isolate item 13 / item 25 failures, single 403 refusals, slow pages and swapped pages", async () => {
  const buildIssue = (count: number) => {
    const issue = structuredClone(ES_TC_BOE_SUMMARY);
    const items =
      issue.data.sumario.diario
        .at(0)
        ?.seccion.at(0)
        ?.departamento.texto.epigrafe.at(0)?.item ??
      panic("Missing supplement");
    const original = items.pop() ?? panic("Missing BOE item");
    const ids = Array.from(
      { length: count },
      (_, index) => `BOE-A-2025-${301 + index}`,
    );
    for (const id of ids) {
      const replaceId = (url: string) =>
        url.replace(original.identificador, () => id);
      items.push({
        ...original,
        identificador: id,
        url_html: replaceId(original.url_html),
        url_xml: replaceId(original.url_xml),
        url_pdf: {
          ...original.url_pdf,
          texto: replaceId(original.url_pdf.texto),
        },
      });
    }
    return { issue, original, ids };
  };

  // Item 13 (503), item 25 (503), and single 403 on item 5 stay in unreadItems while neighbors succeed.
  const full = buildIssue(25);
  const pageWithFaults = (
    await withTestFetch(
      asFetchMock(async (input: string | URL | Request) => {
        const address = input instanceof Request ? input.url : String(input);
        if (address === robotsUrl) {
          return await Promise.resolve(robotsResponse());
        }
        if (address === summary) {
          return await Promise.resolve(Response.json(full.issue));
        }
        const id = new URL(address).searchParams.get("id") ?? "";
        if (id === full.ids[4]) {
          return await Promise.resolve(new Response(null, { status: 403 }));
        }
        if (id === full.ids[12] || id === full.ids[24]) {
          return await Promise.resolve(new Response(null, { status: 503 }));
        }
        return await Promise.resolve(
          new Response(
            ES_TC_BOE_HTML.replaceAll(full.original.identificador, () => id),
            { headers: { "Content-Type": "text/html" } },
          ),
        );
      }),
      async () => await esTcBoeAdapter.fetchPage(day, {}),
    )
  ).unwrap();
  expect(pageWithFaults.decisions).toHaveLength(22);
  expect(
    pageWithFaults.unreadItems?.map((item) => ({
      id: item.listing.sourceDocumentId,
      type: item.outcome.type,
    })),
  ).toEqual([
    { id: full.ids.at(4) ?? "", type: "refused" },
    { id: full.ids.at(12) ?? "", type: "unavailable" },
    { id: full.ids.at(24) ?? "", type: "unavailable" },
  ]);

  // Slow pages stop before the 300 s deadline and return a durable prefix cursor.
  const slow = buildIssue(10);
  await withTestFetch(
    asFetchMock(async (input: string | URL | Request) => {
      const address = input instanceof Request ? input.url : String(input);
      if (address === robotsUrl) {
        return await Promise.resolve(robotsResponse());
      }
      if (address === summary) {
        return await Promise.resolve(Response.json(slow.issue));
      }
      const id = new URL(address).searchParams.get("id") ?? "";
      // Simulate 80 s per detail read so budget (210 s) stops after 3 items.
      testClockMs += 80_000;
      setSystemTime(new Date(testClockMs));
      return await Promise.resolve(
        new Response(
          ES_TC_BOE_HTML.replaceAll(slow.original.identificador, () => id),
          { headers: { "Content-Type": "text/html" } },
        ),
      );
    }),
    async () => {
      const prefix = (await esTcBoeAdapter.fetchPage(day, {})).unwrap();
      expect(prefix.decisions.map((d) => d.sourceDocumentId)).toEqual(
        slow.ids.slice(0, 3),
      );
      const thirdSlowId = slow.ids.at(2) ?? panic("Expected 3rd slow id");
      expect(prefix.nextCursor).toBe(`${day}:${thirdSlowId}`);
    },
  );

  // Swapped pages: server returns BOE-A-2025-302 HTML for BOE-A-2025-301 live and on replay.
  const swappedHtml = ES_TC_BOE_HTML.replaceAll(
    "BOE-A-2025-301",
    "BOE-A-2025-302",
  );
  const swapped = (
    await crawl(
      new Response(swappedHtml, { headers: { "Content-Type": "text/html" } }),
    )
  ).unwrap();
  expect(swapped.decisions).toHaveLength(0);
  expect(swapped.unreadItems).toMatchObject([
    {
      listing: { sourceDocumentId: "BOE-A-2025-301" },
      outcome: { type: "unavailable" },
    },
  ]);
  const valid = (
    await crawl(
      new Response(ES_TC_BOE_HTML, {
        headers: { "Content-Type": "text/html" },
      }),
    )
  ).unwrap();
  const validDecision = valid.decisions.at(0) ?? panic("Expected decision");
  expect((await replay(validDecision, "BOE-A-2025-302"))?.type).toBe(
    "rejected",
  );
});

test("withheld BOE items recheck when allowed later and distinguish rawHash from 404 detail-unavailable", async () => {
  // 404 detail-unavailable vs robots-disallowed produce distinct rawHash so a reason change is stored.
  const absentPage = (
    await crawl(new Response(null, { status: 404 }))
  ).unwrap();
  const absentRow =
    absentPage.decisions.at(0) ?? panic("Expected 404 listing row");
  testClockMs += 48 * 60 * 60 * 1000;
  setSystemTime(new Date(testClockMs));
  const blockedRules = `${ES_TC_BOE_ROBOTS}Disallow: /diario_boe/txt.php?id=BOE-A-2025-301\n`;
  const blockedPage = (
    await crawl(
      new Response(ES_TC_BOE_HTML, {
        headers: { "Content-Type": "text/html" },
      }),
      robotsResponse(blockedRules),
    )
  ).unwrap();
  const withheldRow =
    blockedPage.decisions.at(0) ?? panic("Expected withheld row");
  expect(withheldRow.rawHash).not.toBe(absentRow.rawHash);

  // textlessHeldRecheck re-reads withheld rows: 0 detail requests while blocked, full text once allowed.
  const recheck = esTcBoeAdapter.reconciliation.textlessHeldRecheck;
  const storedInput = {
    raw: new TextEncoder().encode(withheldRow.sourceRaw),
    contentType: withheldRow.sourceRawContentType ?? null,
    sourceDocumentId: withheldRow.sourceDocumentId ?? null,
    caseNumber: withheldRow.caseNumber,
    language: withheldRow.language,
    court: withheldRow.court,
    decisionType: withheldRow.decisionType ?? null,
    decisionDate: withheldRow.decisionDate ?? null,
    ecli: withheldRow.ecli ?? null,
    sourceUrl: withheldRow.sourceUrl ?? null,
    documentUrl: withheldRow.documentUrl ?? null,
    metadata: withheldRow.metadata,
  };
  let detailCalls = 0;
  let allowNow = false;
  await withTestFetch(
    asFetchMock(async (input: string | URL | Request) => {
      const address = input instanceof Request ? input.url : String(input);
      if (address === robotsUrl) {
        return await Promise.resolve(
          robotsResponse(allowNow ? ES_TC_BOE_ROBOTS : blockedRules),
        );
      }
      detailCalls++;
      return await Promise.resolve(
        new Response(ES_TC_BOE_HTML, {
          headers: { "Content-Type": "text/html" },
        }),
      );
    }),
    async () => {
      const stillBlocked = await recheck.buildDecisionFromStored(storedInput);
      expect(detailCalls).toBe(0);
      expect(stillBlocked).toMatchObject({
        type: "built",
        decision: {
          isListingOnly: true,
          metadata: { listedOnlyReason: "robots-disallowed" },
        },
      });
      allowNow = true;
      testClockMs += 25 * 60 * 60 * 1000;
      setSystemTime(new Date(testClockMs));
      const promoted = await recheck.buildDecisionFromStored(storedInput);
      expect(detailCalls).toBe(1);
      expect(promoted).toMatchObject({
        type: "built",
        decision: {
          sourceDocumentId: "BOE-A-2025-301",
          fulltext: expect.stringContaining("Otorgar el amparo."),
        },
      });
      if (promoted.type === "built") {
        expect(promoted.decision.isListingOnly).toBeUndefined();
      }
    },
  );
});

test("BOE robots.txt cache reuses rules within 24 hours and refreshes after expiry", async () => {
  let robotsFetches = 0;
  await withTestFetch(
    asFetchMock(async (input: string | URL | Request) => {
      const address = input instanceof Request ? input.url : String(input);
      if (address === robotsUrl) {
        robotsFetches++;
        return await Promise.resolve(robotsResponse());
      }
      if (address === summary) {
        return await Promise.resolve(Response.json(ES_TC_BOE_SUMMARY));
      }
      return await Promise.resolve(
        new Response(ES_TC_BOE_HTML, {
          headers: { "Content-Type": "text/html" },
        }),
      );
    }),
    async () => {
      (await esTcBoeAdapter.fetchPage(day, {})).unwrap();
      expect(robotsFetches).toBe(1);
      testClockMs += 12 * 60 * 60 * 1000;
      setSystemTime(new Date(testClockMs));
      (await esTcBoeAdapter.fetchPage(day, {})).unwrap();
      expect(robotsFetches).toBe(1);
      testClockMs += 13 * 60 * 60 * 1000;
      setSystemTime(new Date(testClockMs));
      (await esTcBoeAdapter.fetchPage(day, {})).unwrap();
      expect(robotsFetches).toBe(2);
    },
  );
});

test("BOE stops as publisher_refusal on 2 consecutive 403s, 429, or challenge while advancing past isolated 403s", async () => {
  const buildIssue = (count: number) => {
    const issue = structuredClone(ES_TC_BOE_SUMMARY);
    const items =
      issue.data.sumario.diario
        .at(0)
        ?.seccion.at(0)
        ?.departamento.texto.epigrafe.at(0)?.item ??
      panic("Missing supplement");
    const original = items.pop() ?? panic("Missing BOE item");
    const ids = Array.from(
      { length: count },
      (_, index) => `BOE-A-2025-${301 + index}`,
    );
    for (const id of ids) {
      const replaceId = (url: string) =>
        url.replace(original.identificador, () => id);
      items.push({
        ...original,
        identificador: id,
        url_html: replaceId(original.url_html),
        url_pdf: {
          ...original.url_pdf,
          texto: replaceId(original.url_pdf.texto),
        },
        url_xml: replaceId(original.url_xml),
      });
    }
    return { issue, ids, original };
  };

  // 1. All 25 refused -> stops as publisher_refusal after exactly 2 document requests.
  const all25 = buildIssue(25);
  let docRequests = 0;
  const allRefused = await withTestFetch(
    asFetchMock(async (input: string | URL | Request) => {
      const address = input instanceof Request ? input.url : String(input);
      if (address === robotsUrl) {
        return await Promise.resolve(robotsResponse());
      }
      if (address === summary) {
        return await Promise.resolve(Response.json(all25.issue));
      }
      docRequests++;
      return await Promise.resolve(new Response(null, { status: 403 }));
    }),
    async () => await esTcBoeAdapter.fetchPage(day, {}),
  );
  expect(docRequests).toBe(2);
  expect(allRefused.isErr()).toBe(true);
  if (allRefused.isErr()) {
    expect(allRefused.error.stopKind).toBe("publisher_refusal");
  }

  // 2. 403, good, 403 -> continues all 3 requests; planUnreadItems settles both isolated 403s immediately.
  const alternating = buildIssue(3);
  docRequests = 0;
  const altPage = (
    await withTestFetch(
      asFetchMock(async (input: string | URL | Request) => {
        const address = input instanceof Request ? input.url : String(input);
        if (address === robotsUrl) {
          return await Promise.resolve(robotsResponse());
        }
        if (address === summary) {
          return await Promise.resolve(Response.json(alternating.issue));
        }
        docRequests++;
        const id = new URL(address).searchParams.get("id") ?? "";
        if (id === alternating.ids[0] || id === alternating.ids[2]) {
          return await Promise.resolve(new Response(null, { status: 403 }));
        }
        return await Promise.resolve(
          new Response(
            ES_TC_BOE_HTML.replaceAll(
              alternating.original.identificador,
              () => id,
            ),
            { headers: { "Content-Type": "text/html" } },
          ),
        );
      }),
      async () => await esTcBoeAdapter.fetchPage(day, {}),
    )
  ).unwrap();
  expect(docRequests).toBe(3);
  expect(altPage.decisions.map((d) => d.sourceDocumentId)).toEqual([
    alternating.ids.at(1) ?? "",
  ]);
  expect(
    altPage.unreadItems?.map((item) => ({
      id: item.listing.sourceDocumentId,
      type: item.outcome.type,
    })),
  ).toEqual([
    { id: alternating.ids.at(0) ?? "", type: "refused" },
    { id: alternating.ids.at(2) ?? "", type: "refused" },
  ]);
  const altPlan = planUnreadItems(altPage.unreadItems, {});
  expect(altPlan.holding).toBe(0);
  expect(altPlan.streaks).toEqual({});
  expect(altPlan.terminal.map((d) => d.sourceDocumentId)).toEqual([
    alternating.ids.at(0) ?? "",
    alternating.ids.at(2) ?? "",
  ]);

  // 3. 403, robots-disallowed (no HTTP), 403 -> stops after 2 document requests.
  const withheldBetween = buildIssue(3);
  const robotsWithMidBlocked = `${ES_TC_BOE_ROBOTS}Disallow: /diario_boe/txt.php?id=${withheldBetween.ids.at(1) ?? ""}\n`;
  testClockMs += 25 * 60 * 60 * 1000;
  setSystemTime(new Date(testClockMs));
  docRequests = 0;
  const consecutiveAcrossWithheld = await withTestFetch(
    asFetchMock(async (input: string | URL | Request) => {
      const address = input instanceof Request ? input.url : String(input);
      if (address === robotsUrl) {
        return await Promise.resolve(robotsResponse(robotsWithMidBlocked));
      }
      if (address === summary) {
        return await Promise.resolve(Response.json(withheldBetween.issue));
      }
      docRequests++;
      return await Promise.resolve(new Response(null, { status: 403 }));
    }),
    async () => await esTcBoeAdapter.fetchPage(day, {}),
  );
  expect(docRequests).toBe(2);
  expect(consecutiveAcrossWithheld.isErr()).toBe(true);
  if (consecutiveAcrossWithheld.isErr()) {
    expect(consecutiveAcrossWithheld.error.stopKind).toBe("publisher_refusal");
  }

  // 4. 429 on a document stops as publisher_refusal after exactly 1 document request.
  testClockMs += 25 * 60 * 60 * 1000;
  setSystemTime(new Date(testClockMs));
  docRequests = 0;
  const rateLimited = await withTestFetch(
    asFetchMock(async (input: string | URL | Request) => {
      const address = input instanceof Request ? input.url : String(input);
      if (address === robotsUrl) {
        return await Promise.resolve(robotsResponse());
      }
      if (address === summary) {
        return await Promise.resolve(Response.json(all25.issue));
      }
      docRequests++;
      return await Promise.resolve(new Response(null, { status: 429 }));
    }),
    async () => await esTcBoeAdapter.fetchPage(day, {}),
  );
  expect(docRequests).toBe(1);
  expect(rateLimited.isErr()).toBe(true);
  if (rateLimited.isErr()) {
    expect(rateLimited.error.stopKind).toBe("publisher_refusal");
  }

  // 5. Challenge page on a document stops as publisher_refusal after exactly 1 document request.
  docRequests = 0;
  const challenged = await withTestFetch(
    asFetchMock(async (input: string | URL | Request) => {
      const address = input instanceof Request ? input.url : String(input);
      if (address === robotsUrl) {
        return await Promise.resolve(robotsResponse());
      }
      if (address === summary) {
        return await Promise.resolve(Response.json(all25.issue));
      }
      docRequests++;
      return await Promise.resolve(
        new Response(
          '<!doctype html><html><head><title>Just a moment...</title></head><body><script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script></body></html>',
          { status: 200, headers: { "Content-Type": "text/html" } },
        ),
      );
    }),
    async () => await esTcBoeAdapter.fetchPage(day, {}),
  );
  expect(docRequests).toBe(1);
  expect(challenged.isErr()).toBe(true);
  if (challenged.isErr()) {
    expect(challenged.error.stopKind).toBe("publisher_refusal");
  }

  // 6. Isolated 403 at end of a 25-item batch advances the cursor so the next cycle starts at item 26.
  const full26 = buildIssue(26);
  const item25Id = full26.ids.at(24) ?? panic("Expected 25th id");
  const item26Id = full26.ids.at(25) ?? panic("Expected 26th id");
  const secondCycleIds: string[] = [];
  await withTestFetch(
    asFetchMock(async (input: string | URL | Request) => {
      const address = input instanceof Request ? input.url : String(input);
      if (address === robotsUrl) {
        return await Promise.resolve(robotsResponse());
      }
      if (address === summary) {
        return await Promise.resolve(Response.json(full26.issue));
      }
      const id = new URL(address).searchParams.get("id") ?? "";
      if (id === item25Id) {
        return await Promise.resolve(new Response(null, { status: 403 }));
      }
      if (id === item26Id) {
        secondCycleIds.push(id);
      }
      return await Promise.resolve(
        new Response(
          ES_TC_BOE_HTML.replaceAll(full26.original.identificador, () => id),
          { headers: { "Content-Type": "text/html" } },
        ),
      );
    }),
    async () => {
      const firstBatch = (await esTcBoeAdapter.fetchPage(day, {})).unwrap();
      expect(firstBatch.decisions).toHaveLength(24);
      expect(
        firstBatch.unreadItems?.map((u) => ({
          id: u.listing.sourceDocumentId,
          type: u.outcome.type,
        })),
      ).toEqual([{ id: item25Id, type: "refused" }]);
      expect(planUnreadItems(firstBatch.unreadItems, {}).holding).toBe(0);
      expect(firstBatch.nextCursor).toBe(`${day}:${item25Id}`);

      const secondBatch = (
        await esTcBoeAdapter.fetchPage(firstBatch.nextCursor, {})
      ).unwrap();
      expect(secondCycleIds).toEqual([item26Id]);
      expect(secondBatch.decisions.map((d) => d.sourceDocumentId)).toEqual([
        item26Id,
      ]);
    },
  );
});

test("BOE stops on 451 pair, challenge 403/404 and sends matching User-Agent and Accept-Encoding: identity", async () => {
  const expectedUa = getIngestionUserAgent();

  // 1. Same User-Agent on robots, daily summary and detail, plus Accept-Encoding: identity on robots.
  const seenHeaders = new Map<string, Headers>();
  (
    await withTestFetch(
      asFetchMock(async (input: string | URL | Request, init?: RequestInit) => {
        const address = input instanceof Request ? input.url : String(input);
        const headers = new Headers(
          input instanceof Request ? input.headers : init?.headers,
        );
        seenHeaders.set(address, headers);
        if (address === robotsUrl) {
          return await Promise.resolve(robotsResponse());
        }
        if (address === summary) {
          return await Promise.resolve(Response.json(ES_TC_BOE_SUMMARY));
        }
        return await Promise.resolve(
          new Response(ES_TC_BOE_HTML, {
            headers: { "Content-Type": "text/html" },
          }),
        );
      }),
      async () => await esTcBoeAdapter.fetchPage(day, {}),
    )
  ).unwrap();
  expect(seenHeaders.get(robotsUrl)?.get("user-agent")).toBe(expectedUa);
  expect(seenHeaders.get(robotsUrl)?.get("accept-encoding")).toBe("identity");
  expect(seenHeaders.get(summary)?.get("user-agent")).toBe(expectedUa);
  expect(
    seenHeaders.get(ES_TC_BOE_LISTING.item.url_html)?.get("user-agent"),
  ).toBe(expectedUa);

  // 2. 451 counts like 403: 403 followed by 451 stops on request 2 as publisher_refusal.
  const issue3 = structuredClone(ES_TC_BOE_SUMMARY);
  const items3 =
    issue3.data.sumario.diario
      .at(0)
      ?.seccion.at(0)
      ?.departamento.texto.epigrafe.at(0)?.item ?? panic("Missing supplement");
  const base3 = items3.pop() ?? panic("Missing item");
  for (const id of ["BOE-A-2025-301", "BOE-A-2025-302", "BOE-A-2025-303"]) {
    const rep = (url: string) => url.replace(base3.identificador, () => id);
    items3.push({
      ...base3,
      identificador: id,
      url_html: rep(base3.url_html),
      url_pdf: { ...base3.url_pdf, texto: rep(base3.url_pdf.texto) },
      url_xml: rep(base3.url_xml),
    });
  }
  let pair451Requests = 0;
  const pair451 = await withTestFetch(
    asFetchMock(async (input: string | URL | Request) => {
      const address = input instanceof Request ? input.url : String(input);
      if (address === robotsUrl) {
        return await Promise.resolve(robotsResponse());
      }
      if (address === summary) {
        return await Promise.resolve(Response.json(issue3));
      }
      pair451Requests++;
      const status = pair451Requests === 1 ? 403 : 451;
      return await Promise.resolve(new Response(null, { status }));
    }),
    async () => await esTcBoeAdapter.fetchPage(day, {}),
  );
  expect(pair451Requests).toBe(2);
  expect(pair451.isErr()).toBe(true);
  if (pair451.isErr()) {
    expect(pair451.error.stopKind).toBe("publisher_refusal");
  }

  // 3. 403 with challenge header and 404 with challenge body each stop after 1 document request.
  for (const makeChallengeResponse of [
    () =>
      new Response("<!doctype html><title>Blocked</title>", {
        status: 403,
        headers: {
          "Content-Type": "text/html",
          "cf-mitigated": "challenge",
        },
      }),
    () =>
      new Response(
        '<!doctype html><html><head><title>Just a moment...</title></head><body><script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script></body></html>',
        {
          status: 404,
          headers: { "Content-Type": "text/html" },
        },
      ),
  ]) {
    let challengeDocRequests = 0;
    const res = await withTestFetch(
      asFetchMock(async (input: string | URL | Request) => {
        const address = input instanceof Request ? input.url : String(input);
        if (address === robotsUrl) {
          return await Promise.resolve(robotsResponse());
        }
        if (address === summary) {
          return await Promise.resolve(Response.json(issue3));
        }
        challengeDocRequests++;
        return await Promise.resolve(makeChallengeResponse());
      }),
      async () => await esTcBoeAdapter.fetchPage(day, {}),
    );
    expect(challengeDocRequests).toBe(1);
    expect(res.isErr()).toBe(true);
    if (res.isErr()) {
      expect(res.error.stopKind).toBe("publisher_refusal");
    }
  }
});
