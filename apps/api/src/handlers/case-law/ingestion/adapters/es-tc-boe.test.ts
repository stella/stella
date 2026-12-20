import { panic } from "better-result";
import { afterEach, beforeEach, expect, test } from "bun:test";
import fc from "fast-check";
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
import { assertProperty } from "@stll/property-testing";

import { withProvisionQuotations } from "@/api/handlers/case-law/decisions/provision-quotations";
import { censusCapabilityFor } from "@/api/lib/case-law/completeness-census-capabilities";
import {
  DECISION_TARGET,
  MAX_QUOTATIONS,
} from "@/api/lib/case-law/provision-quotations";
import { DECISION_READER_PROSE_BYTES } from "@/api/lib/case-law/reader-text-fields";
import {
  ES_TC_BOE_HTML,
  ES_TC_BOE_LISTING,
  ES_TC_BOE_SUMMARY,
} from "@/api/tests/helpers/case-law-enrolled-fixtures";
import { withTestFetch } from "@/api/tests/helpers/test-fetch";
import { asFetchMock } from "@/api/tests/helpers/test-tool-set";

const originalSleep = Bun.sleep;
beforeEach(() => {
  Bun.sleep = async () => {
    // All BOE responses are local fixtures, so no publisher cooldown is needed.
  };
});
afterEach(() => {
  Bun.sleep = originalSleep;
});

const day = "2025-07-14";
const summary = "https://www.boe.es/datosabiertos/api/boe/sumario/20250714";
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

const crawl = async (detail: Response) =>
  await withTestFetch(
    asFetchMock(async (input: string | URL | Request) => {
      const address = input instanceof Request ? input.url : String(input);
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
    fc.asyncProperty(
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
    const result = await esTcBoeAdapter.reconciliation.buildDecision({
      ...ES_TC_BOE_LISTING,
      item: {
        identificador: item.identificador,
        titulo: `Corrección de errores ${caption} y 2/2024 (BOE-A-2024-72), que cita la Sentencia 9/2024 (BOE-A-2024-90)`,
        url_pdf: item.url_pdf,
      },
    });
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
    asFetchMock(
      async () =>
        new Response(html, { headers: { "Content-Type": "text/html" } }),
    ),
    async () =>
      await esTcBoeAdapter.reconciliation.buildDecision({
        ...ES_TC_BOE_LISTING,
        item: {
          ...item,
          titulo: listingTitle,
          identificador: id,
          url_html: replaceId(item.url_html ?? panic("Expected HTML link")),
          url_xml: replaceId(item.url_xml ?? panic("Expected XML link")),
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
      asFetchMock(
        async () =>
          new Response(html, { headers: { "Content-Type": "text/html" } }),
      ),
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

test("an oversized BOE issue advances one durable document cursor per run despite listing changes", async () => {
  const issue = structuredClone(ES_TC_BOE_SUMMARY);
  const items =
    issue.data.sumario.diario
      .at(0)
      ?.seccion.at(0)
      ?.departamento.texto.epigrafe.at(0)?.item ?? panic("Missing supplement");
  const original = items.pop() ?? panic("Missing BOE item");
  const ids = Array.from(
    { length: 101 },
    (_, index) => `BOE-A-2025-${301 + index}`,
  );
  const deadline =
    esTcBoeAdapter.pageTimeoutMs ?? panic("Missing BOE page deadline");
  expect(ids.length * esTcBoeAdapter.minRequestIntervalMs).toBeGreaterThan(
    deadline,
  );
  expect(esTcBoeAdapter.maxSyncPages).toBe(1);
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
  const reads: string[] = [];
  await withTestFetch(
    asFetchMock(async (input: string | URL | Request) => {
      const address = input instanceof Request ? input.url : String(input);
      if (address === summary) {
        items.reverse();
        return await Promise.resolve(Response.json(issue));
      }
      const id =
        new URL(address).searchParams.get("id") ??
        panic("Missing detail identifier");
      reads.push(id);
      return await Promise.resolve(
        new Response(
          ES_TC_BOE_HTML.replaceAll(original.identificador, () => id),
          {
            headers: { "Content-Type": "text/html" },
          },
        ),
      );
    }),
    async () => {
      let cursor = day;
      for (const [index, id] of ids.entries()) {
        const page = (await esTcBoeAdapter.fetchPage(cursor, {})).unwrap();
        expect(page.decisions.map((record) => record.sourceDocumentId)).toEqual(
          [id],
        );
        expect(page.nextCursor).toBe(
          index === ids.length - 1 ? "2025-07-15" : `${day}:${id}`,
        );
        cursor = page.nextCursor ?? panic("Expected BOE resume cursor");
        // Removal of the most recently stored item cannot rewind the walk.
        if (index === 0) {
          items.pop();
        }
      }
    },
  );
  expect(reads).toEqual(ids);
});
