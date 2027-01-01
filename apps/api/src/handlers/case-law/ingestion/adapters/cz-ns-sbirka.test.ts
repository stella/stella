/**
 * cz-ns-sbirka against the pages sbirka.nsoud.cz served, and its walk against
 * scripted sitemaps.
 *
 * Every detail page, sitemap and archive page here is a recording beside a
 * provenance sidecar, so a changed byte fails the capture suite rather than
 * quietly changing what these assertions are about. The walk's behaviour
 * beyond reading one response (moving through the sitemaps, standing still at
 * the newest entry, meeting an edited entry again, stopping on an unread page)
 * runs through a stubbed transport.
 */
import { panic, Result } from "better-result";
import { afterEach, describe, expect, spyOn, test } from "bun:test";

import {
  ADAPTER_KEYS,
  CZ_NS_SBIRKA_VAZNY_SLICE,
} from "@stll/case-law-ingestion-core/ingestion-constants";
import {
  decodeSourceRawEnvelope,
  encodeSourceRawEnvelope,
  SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
} from "@stll/case-law-ingestion-core/ingestion-types";
import type { IngestionResult } from "@stll/case-law-ingestion-core/ingestion-types";
import {
  inspectPublisherFieldCoverage,
  PUBLISHER_FIELD_COVERAGE_EVENT,
} from "@stll/case-law-ingestion-core/publisher-field-coverage";
import {
  CZ_NS_SBIRKA_MAIN_READING_KEPT_EVENT,
  CZ_NS_SBIRKA_MAIN_READING_RUN_COUNT_EVENT,
} from "@stll/case-law-parsers/cz-ns-sbirka";
import { load } from "@stll/html";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";
import { hasUsableAst } from "@stll/legal-ast/document-ast";
import { INGESTION_STOP_KIND } from "@stll/legal-atlas/ingestion-cycle";

import {
  buildCzNsSbirkaDecision,
  CZ_NS_SBIRKA_PAGE_SIZE,
  czNsSbirkaAdapter,
  czNsSbirkaDockets,
  czNsSbirkaEntryUrl,
  czNsSbirkaFetchPage,
  czNsSbirkaLanguageOf,
  czNsSbirkaSliceUrl,
  encodeCzNsSbirkaCursor,
  readCzNsSbirkaArchivePage,
  readCzNsSbirkaEntry,
  readCzNsSbirkaSitemap,
  readCzNsSbirkaSitemapIndex,
} from "@/api/handlers/case-law/ingestion/adapters/cz-ns-sbirka";
import { readObservedDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision-identity";
import { czCourtFromEcli } from "@/api/lib/case-law/cz-ecli-courts";
import { decisionTypeKind } from "@/api/lib/case-law/decision-type-kind";
import {
  CZ_NS_COLLECTION_METADATA_KEY,
  CZ_NS_COLLECTION_METADATA_URL_SCHEMA,
  readStoredCzNsCollectionEntry,
} from "@/api/lib/legal-search/cz-ns-collection-entry";
import { heldDecisionAttachmentForAdapter } from "@/api/lib/legal-search/held-decision-attachment";
import { logger } from "@/api/lib/observability/logger";
import { isRecord } from "@/api/lib/type-guards";
import {
  CZ_NS_SBIRKA_HEADING_ONLY_FIXTURE,
  CZ_NS_SBIRKA_RECORDINGS,
  czNsSbirkaRecordedPage,
  type CzNsSbirkaRecording,
} from "@/api/tests/helpers/case-law-enrolled-fixtures";
import { createTestFetch } from "@/api/tests/helpers/test-fetch";
import { asFetchMock } from "@/api/tests/helpers/test-tool-set";

const testFetchState = createTestFetch();
afterEach(() => {
  testFetchState.restore();
});

const FIXTURES = new URL("__fixtures__/", import.meta.url);

const recorded = async (name: string): Promise<string> =>
  new TextDecoder().decode(
    Bun.gunzipSync(await Bun.file(new URL(name, FIXTURES)).bytes()),
  );

const reportPage = (
  lines: readonly string[],
) => `<h1>Rozhodnutí Nejvyššího soudu ze dne 01.01.2004, sp. zn. Ts 1/2003</h1>
<div class="breadcrumbs"><a>Rok 2004</a></div>
<table class="content-table"><tr><td>Heslo:</td><td>Dokazování</td></tr>
<tr><td></td><td><div class="detail-section__table-heading">Sbírkový text rozhodnutí</div>
${lines.map((line) => `<p>${line}</p>`).join("")}</td></tr></table>`;

const reportContents =
  "OBSAH<br>I. Úvod<br>II. Předměty průzkumu<br>III. Závěry";
const reportStart = [
  "Č. 36",
  "Zpráva",
  reportContents,
  "I. ÚVOD",
  "Společný úvod.",
];
const reportEnd = ["III. ZÁVĚRY", "Společný závěr."];

describe("editions of a collection report", () => {
  test.each([1, 11, 22])(
    "keeps the published block range of section %i",
    (section) => {
      const lines = [`${section}. Dokazování`, "Obsah tohoto oddílu."];
      const decision =
        buildCzNsSbirkaDecision({
          postId: String(section),
          detailHtml: reportPage([
            ...reportStart,
            "II. PŘEDMĚTY PRŮZKUMU",
            ...lines,
            ...reportEnd,
          ]),
        }) ?? panic("missing report");
      const entry = entryOf(decision);
      expect(entry.reportEdition?.extent).toBe("section");
      expect(entry.number).toBe("36");
      expect(entry.keywords).toEqual(["Dokazování"]);
      expect(entry.legalSentence).toBeNull();
      const edition = entry.reportEdition;
      if (edition?.extent !== "section") {
        panic("missing section");
      }
      const part = edition.sectionPart;
      expect(part.sectionNumber).toBe(section);
      expect(part.collectionLabel).toBe("Č. 36");
      if (!hasUsableAst(decision.documentAst)) {
        panic("missing text");
      }
      expect(
        decision.documentAst.blocks
          .slice(part.firstBlock, part.afterLastBlock)
          .map((block) => block.plainText),
      ).toEqual(lines);
    },
  );

  test("certifies a full edition only when it contains every listed subsection", () => {
    const headings = ["1. První téma", "2. Druhé téma", "3. Třetí téma"];
    const build = (sections: readonly string[]) =>
      entryOf(
        buildCzNsSbirkaDecision({
          postId: "7",
          detailHtml: reportPage([
            ...reportStart,
            ...headings,
            "II. PŘEDMĚTY PRŮZKUMU",
            ...sections.flatMap((line) => [line, "Poznatky z průzkumu."]),
            ...reportEnd,
          ]),
        }) ?? panic("missing report"),
      );
    expect(build(headings).reportEdition?.extent).toBe("complete");
    expect(build(headings.slice(0, 2)).reportEdition?.extent).toBeUndefined();
    expect(build(headings.toReversed()).reportEdition?.extent).toBeUndefined();
  });
});

/** A branded row value, compared as the plain value it holds. */
const observed = (value: unknown): unknown => value;

const built = (postId: CzNsSbirkaRecording): IngestionResult =>
  buildCzNsSbirkaDecision({
    postId,
    detailHtml: czNsSbirkaRecordedPage(postId),
  }) ?? panic(`${postId} built nothing`);

const observeCourt = (input: IngestionResult) =>
  readObservedDecision({
    input,
    heldDecisionAttachment: heldDecisionAttachmentForAdapter(
      czNsSbirkaAdapter.key,
    ),
    metadataUrlSchema: CZ_NS_COLLECTION_METADATA_URL_SCHEMA,
  });

const expectWaiting = (input: IngestionResult) => {
  const result = observeCourt(input);
  expect(result.isErr() && result.error._tag).toBe("court_unrecognized");
};

describe("the collection citation identifies the deciding court", () => {
  const ns = "Nejvyšší soud";
  const prague = "Vrchní soud v Praze";
  const docket = "26 Cdo 4795/2017";
  const identities = {
    "5819": [ns, docket, "2019-02-20", "NS:2019:26.CDO.4795.2017.1"],
    "15158": [
      ns,
      "29 Cdo 1885/2019",
      "2021-04-29",
      "NS:2021:29.CDO.1885.2019.1",
    ],
    "18598": [ns, "28 Cdo 509/2021", "2021-04-27", "NS:2021:28.CDO.509.2021.1"],
    "19679": [ns, "Cpjn 201/2021", "2022-03-09", "NS:2022:CPJN.201.2021.1"],
    "10001": [ns, "1 Cz 34/72", "1972-06-29", "NS:1972:1.CZ.34.1972.1"],
    "9586": [ns, "6 Cz 90/70", "1970-10-14", "NS:1970:6.CZ.90.1970.1"],
    "13914": [ns, "6 Tdo 1314/2003", "2003-12-10"],
    "4320": [
      prague,
      "14 To 158/2019",
      "2022-01-14",
      "VSPH:2020:14.TO.158.2019.1",
    ],
    "14047": ["Vrchní soud v Olomouci", "4 Tmo 11/2004", "2004-05-14"],
    "14085": ["Městský soud v Praze", "16 Co 468/2003", "2003-10-14"],
    "14095": [prague, "4 To 61/2003", "2003-09-19"],
    "14098": [prague, "8 To 90/03", "2003-08-06"],
    "14102": [
      "Krajský soud v Českých Budějovicích – pobočka v Táboře",
      "14 To 130/2004",
      "2004-04-15",
    ],
  } as const satisfies Record<
    CzNsSbirkaRecording,
    readonly [string, string, string, string?]
  >;

  test("reads the recorded identities through the attachment boundary", () => {
    for (const id of CZ_NS_SBIRKA_RECORDINGS) {
      const decision = built(id);
      const [court, number, date, identifier] = identities[id];
      expect([
        decision.court,
        decision.caseNumber,
        decision.decisionDate,
        decision.ecli,
      ]).toEqual([court, number, date, identifier && `ECLI:CZ:${identifier}`]);
      const result = observeCourt(decision);
      expect(observed(result.unwrap().observed.court)).toBe(court);
      if (id === "14098") {
        expect(entryOf(decision).title).toContain(
          "ECLI:CZ:NS:2003:8.TO.90.1903.1",
        );
      }
    }
  });

  test("only documented court refinements differ from the recorded main results", () => {
    // Baseline from 712a052c3d, including the lower-court recordings.
    const main = {
      "5819": ns,
      "15158": ns,
      "18598": ns,
      "19679": ns,
      "10001": ns,
      "9586": ns,
      "13914": ns,
      "14085": ns,
      "14095": ns,
      "14098": ns,
      "4320": prague,
      "14047": "Vrchní soud v Olomouci",
      "14102": "Krajský soud v Českých Budějovicích",
    } satisfies Record<CzNsSbirkaRecording, string>;
    const changes = {
      "14085": "Městský soud v Praze", // Co citation replaces the NS heading.
      "14095": prague, // To citation replaces the NS heading.
      "14098": prague, // To citation supersedes the NS ECLI.
      "14102": identities["14102"][0], // Citation specifies the parent's branch.
    };
    expect(
      Object.fromEntries(
        CZ_NS_SBIRKA_RECORDINGS.map((id) => [id, observed(built(id).court)]),
      ),
    ).toEqual({ ...main, ...changes });
  });

  const supreme = "Nejvyššího soudu";
  const high = "Vrchního soudu v Praze";
  const ecli = "ECLI:CZ:NS:2019:26.CDO.4795.2017.1";
  const citation = (court: string) =>
    `(Rozsudek ${court} ze dne 20. 2. 2019, sp. zn. ${docket})`;
  const heading = `Rozsudek ${high} ze dne 20.02.2019, sp. zn. ${docket}`;
  const post = (lines: string[], title = heading, row = "") =>
    buildCzNsSbirkaDecision({
      postId: "1",
      detailHtml: reportPage(lines)
        .replace(/<h1>.*<\/h1>/u, () => `<h1>${title}</h1>`)
        .replace("<tr>", () =>
          row ? `<tr><td>Soud:</td><td>${row}</td></tr><tr>` : "<tr>",
        ),
    }) ?? panic("missing collection entry");

  test("preserves main for historical names and unknown or mixed registers", () => {
    for (const state of [
      "ČSR",
      "ČSSR",
      "SSR",
      "ČSFR",
      "Československé socialistické republiky",
    ]) {
      const title = `${heading.replace(high, () => `${supreme} ${state}`)}, ${ecli}`;
      const decision = post([], title, `${ns} ${state}`);
      expect(observed(decision.court)).toBe(ns);
      expect(entryOf(decision).title).toBe(title);
    }
    for (const numbers of ["1 Xyz 1/99", "14 To 130/2004, 26 Cdo 4795/2017"]) {
      const title = heading
        .replace(high, () => supreme)
        .replace(docket, () => numbers);
      expect(observed(post([], title).court)).toBe(ns);
      expect(observed(post([], `${title}, ${ecli}`).ecli)).toBe(ecli);
    }
  });

  test("a citation can refine only its own parent court", () => {
    const title = heading.replace(high, "").replace("Cdo", "Co");
    const line = citation(
      "Krajského soudu v Českých Budějovicích – pobočka v Táboře",
    ).replace("Cdo", "Co");
    const identified = post(
      [line],
      `${title}, ECLI:CZ:VSPH:2019:26.CO.4795.2017.1`,
    );
    expect(observed(identified.court)).toBe(prague);
  });

  test("missing names and conflicting courts wait before attachment", () => {
    expectWaiting(post([], heading.replace(high, "")));
    const lower = heading.replace("Cdo", "Co");
    const other = citation("Městského soudu v Praze").replace("Cdo", "Co");
    expectWaiting(post([other], lower));
    expectWaiting(
      post(
        [other],
        lower.replace(high, () => supreme),
        prague,
      ),
    );
    expectWaiting(post([other], `${lower}, ${ecli}`, ns));
    expect(observed(post([], `${lower}, ${ecli}`, ns).court)).toBe(prague);
    expect(
      observed(
        post([], `${lower.replace(high, () => supreme)}, ${ecli}`, prague)
          .court,
      ),
    ).toBe(prague);
  });

  test("a citation naming a court the directory does not know changes nothing", () => {
    const lower = heading.replace("Cdo", "Co");
    const unknown = citation("Vrch. soudu v Praze").replace("Cdo", "Co");
    expect(observed(post([unknown], lower, prague).court)).toBe(prague);
    const supremeHeading = lower.replace(high, () => supreme);
    expect(observed(post([unknown], supremeHeading, prague).court)).toBe(
      prague,
    );
    expectWaiting(post([unknown], supremeHeading));
  });

  test("a printed branch outlasts a citation of its parent court", () => {
    const branch = "Krajský soud v Českých Budějovicích – pobočka v Táboře";
    const title = `${heading
      .replace(high, () => supreme)
      .replace(docket, "14 To 130/2004")}, ${ecli}`;
    const parent = citation("Krajského soudu v Českých Budějovicích").replace(
      docket,
      "14 To 130/2004",
    );
    expect(observed(post([parent], title, branch).court)).toBe(branch);
    const own = parent.replace(
      "Budějovicích",
      "Budějovicích – pobočka v Táboře",
    );
    expect(own).not.toBe(parent);
    for (const lines of [
      [parent, own],
      [own, parent],
    ]) {
      expect(observed(post(lines, title, branch).court)).toBe(branch);
      expect(observed(post(lines, title).court)).toBe(branch);
    }
  });

  test("a citation of another kind of decision is not this decision's", () => {
    const lower = heading.replace("Cdo", "Co");
    const order = citation("Městského soudu v Praze")
      .replace("Cdo", "Co")
      .replace("Rozsudek", "Usnesení");
    expect(observed(post([order], lower).court)).toBe(prague);
    const generic = citation(high)
      .replace("Cdo", "Co")
      .replace("Rozsudek", "Rozhodnutí");
    const supremeHeading = lower.replace(high, () => supreme);
    expect(observed(post([generic], supremeHeading).court)).toBe(prague);
    expectWaiting(post([order], supremeHeading));
  });

  test("a citation answers where the page states no court", () => {
    const title = heading
      .replace(`${high} `, "")
      .replace(docket, "25 Co 499/1997");
    const line = citation(high).replace(docket, "25 Co 499/97 - 33");
    expect(observed(post([line], title).court)).toBe(prague);
    expectWaiting(post([], title));
    const unnamed = heading.replace(`${high} `, "");
    expect(observed(post([citation(supreme)], unnamed).court)).toBe(ns);
    const stopped = citation(supreme).replace(/\)$/u, ".)");
    expect(observed(post([stopped], unnamed).court)).toBe(ns);
    const order = citation(supreme).replace("Rozsudek", "Usnesení");
    expectWaiting(post([order], unnamed));
    expectWaiting(post([citation(supreme).replace("2019", "2018")], unnamed));
  });

  test("a citation is matched with its sheet number", () => {
    const title = heading
      .replace(high, () => supreme)
      .replace(docket, "25 Co 499/1997");
    const line = citation(high).replace(docket, "25 Co 499/97 - 33");
    expect(observed(post([line], title).court)).toBe(prague);
  });

  test("joined lower registers require matching date and grammar keys", () => {
    const shared = [
      "25 Co 498, 499/97",
      "25 Co 498/97, 499/97",
      "25 Co 498/1997, 499/1997",
      "25 Co 498 a 499/97",
    ];
    const mixed = [
      "14 To 130/2004, 14 Co 131/2004",
      "14 Co 131/04, 14 To 130/04",
      "14 To 130/2004 a 14 Co 131/2004",
    ];
    const single = citation(high).replace(docket, "25 Co 499/1997");
    const joined = heading
      .replace(high, () => supreme)
      .replace(docket, "25 Co 498, 499/97");
    expect(observed(post([single], joined).court)).toBe(prague);
    for (const variants of [shared, mixed]) {
      for (const numbers of variants) {
        const title = `${heading.replace(high, () => supreme).replace(docket, () => numbers)}, ${ecli}`;
        expectWaiting(post([], title));
        for (const cited of variants) {
          const line = citation(high).replace(docket, () => cited);
          expectWaiting(post([line.replace("2019", "2018")], title));
          expectWaiting(
            post([line.replace("499", "999").replace("131", "999")], title),
          );
          const decision = post([line], title);
          expect(observed(decision.court)).toBe(prague);
          expect(observed(decision.ecli)).toBeUndefined();
          expect(entryOf(decision).title).toBe(title);
        }
      }
    }
  });

  test.each(["Co", "To", "Cmo", "Tmo"])(
    "the Supreme Court cannot decide a %s docket",
    (register) => {
      const line = citation(supreme).replace("Cdo", () => register);
      const title = heading
        .replace(high, () => supreme)
        .replace("Cdo", () => register);
      expectWaiting(post([line], title));
      expectWaiting(post([], title));
      const printed = `${title}, ${ecli}`;
      const decision = post(
        [citation(high).replace("Cdo", () => register)],
        printed,
      );
      expect(observed(decision.court)).toBe(prague);
      expect(observed(decision.ecli)).toBeUndefined();
      expect(entryOf(decision).title).toBe(printed);
    },
  );
});

/** The collection entry a built decision carries, read back as stored. */
const entryOf = (decision: IngestionResult) =>
  readStoredCzNsCollectionEntry(structuredClone(decision.metadata)) ??
  panic("the decision carries no collection entry");

const reporterCitations = (decision: IngestionResult): string[] =>
  (decision.identifiers ?? []).flatMap((identifier) =>
    identifier.type === DECISION_IDENTIFIER_TYPES.REPORTER_CITATION
      ? [identifier.value]
      : [],
  );

const headings = (decision: IngestionResult): string[] =>
  hasUsableAst(decision.documentAst)
    ? decision.documentAst.blocks.flatMap((block) =>
        block.type === "heading" ? [block.plainText] : [],
      )
    : [];

describe("an entry's detail page as a decision", () => {
  test("a pre-1993 Slovak decision: R 9/1971, the case that names this source", () => {
    const decision = built("9586");
    expect(observed(decision.sourceDocumentId)).toBe("9586");
    expect(observed(decision.caseNumber)).toBe("6 Cz 90/70");
    expect(observed(decision.ecli)).toBe("ECLI:CZ:NS:1970:6.CZ.90.1970.1");
    expect(observed(decision.decisionDate)).toBe("1970-10-14");
    expect(observed(decision.decisionType)).toBe("rozsudek");
    expect(observed(decision.language)).toBe("sk");
    expect(observed(decision.sourceUrl)).toBe(
      "https://sbirka.nsoud.cz/sbirka/9586/",
    );
    expect(reporterCitations(decision)).toEqual(["Rc 9/1971", "R 9/1971"]);
    const entry = entryOf(decision);
    expect(entry).toMatchObject({
      postId: "9586",
      part: "civil",
      kind: "Rozhodnutí ve věcech občanskoprávních, obchodních a správních",
      number: "9",
      year: 1971,
      issue: "1",
      statedCourt: "Nejvyšší soud SSR",
      exports: {
        pdf: "https://sbirka.nsoud.cz/export/sbirky?collectionIds=9586",
        epub: "https://sbirka.nsoud.cz/export/epub-sbirky?epubCollectionIds=9586",
      },
    });
    expect(entry.title).toContain("sp. zn. 6 Cz 90/70");
    expect(entry.keywords).toContain("Výrobní prostředky");
    expect(entry.citedProvisions.length).toBeGreaterThan(1);
    expect(decision.textFields.legalSentence).toMatchObject({
      type: "present",
    });
    // The row's court is the one the ECLI names; the page's stays in the entry.
    const fromEcli = czCourtFromEcli(decision.ecli);
    expect(fromEcli.type === "named" && fromEcli.court).toBe(decision.court);
    // The editors' summary of the history is set apart from the reasons.
    expect(headings(decision)).toEqual([
      "Sbírkový text rozhodnutí",
      "Z odôvodnenia:",
    ]);
    const roles = hasUsableAst(decision.documentAst)
      ? decision.documentAst.blocks
          .slice(0, 4)
          .map((block) => ("role" in block ? block.role : undefined))
      : [];
    expect(roles).toEqual([
      "publisher-heading",
      "apparatus",
      "apparatus",
      "apparatus",
    ]);
  });

  test("a Supreme Court decision the court's database also holds", () => {
    const decision = built("5819");
    expect(observed(decision.caseNumber)).toBe("26 Cdo 4795/2017");
    // Stored as the collection states it, whatever the database spells.
    expect(observed(decision.ecli)).toBe("ECLI:CZ:NS:2019:26.CDO.4795.2017.1");
    expect(observed(decision.court)).toBe("Nejvyšší soud");
    expect(observed(decision.language)).toBe("cs");
    const entry = entryOf(decision);
    expect(entry.part).toBe("civil");
    expect(reporterCitations(decision)).toEqual([
      `Rc ${entry.number ?? ""}/${String(entry.year)}`,
      `R ${entry.number ?? ""}/${String(entry.year)}`,
    ]);
    expect(observed(decision.metadata["caseNumberReading"])).toBe("grammar");
  });

  test("a pre-1993 decision in Czech", () => {
    const decision = built("10001");
    expect(observed(decision.caseNumber)).toBe("1 Cz 34/72");
    expect(observed(decision.language)).toBe("cs");
    expect(observed(decision.decisionDate)).toBe("1972-06-29");
    expect(entryOf(decision).statedCourt).not.toBeNull();
  });

  test("a stanovisko is an opinion, and names no part of the collection", () => {
    const decision = built("19679");
    expect(observed(decision.caseNumber)).toBe("Cpjn 201/2021");
    expect(observed(decision.decisionType)).toBe("stanovisko");
    expect(decisionTypeKind(decision.decisionType)).toBe("opinion");
    const entry = entryOf(decision);
    expect(entry.kind).toBe("Stanoviska");
    expect(entry.part).toBeNull();
    // A citation that leaves the part out is the only one this entry answers.
    expect(reporterCitations(decision)).toEqual(["R 1/2022"]);
    expect(decision.textFields.abstract).toMatchObject({ type: "present" });
  });

  test("a page stating only keywords and provisions reads its heading and breadcrumb", () => {
    const decision = built("13914");
    expect(observed(decision.caseNumber)).toBe("6 Tdo 1314/2003");
    expect(observed(decision.decisionDate)).toBe("2003-12-10");
    expect(observed(decision.decisionType)).toBe("usnesení");
    expect(observed(decision.ecli)).toBeUndefined();
    expect(observed(decision.court)).toBe("Nejvyšší soud");
    const entry = entryOf(decision);
    expect(entry).toMatchObject({
      year: 2004,
      issue: "7",
      number: null,
      kind: null,
      statedCourt: null,
    });
    expect(reporterCitations(decision)).toEqual([]);
  });

  test("the row's decision date is stored; the heading that disagrees is kept", () => {
    const decision = built("4320");
    expect(observed(decision.decisionDate)).toBe("2022-01-14");
    expect(entryOf(decision).title).toContain("ze dne 14.01.2020");
    expect(observed(decision.caseNumber)).toBe("14 To 158/2019");
  });

  test("the rows only some entries state are kept in the entry", () => {
    expect(entryOf(built("15158")).affectedDecisions.at(0)).toContain(
      "Cpjn 206/2010",
    );
    expect(entryOf(built("18598")).constitutionalComplaint).toContain(
      "III. ÚS 1995/21",
    );
    expect(entryOf(built("9586"))).toMatchObject({
      affectedDecisions: [],
      constitutionalComplaint: null,
    });
  });

  test("the raw is the detail page verbatim, keyed by the post id", () => {
    const decision = built("9586");
    expect(observed(decision.sourceRawContentType)).toBe(
      SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
    );
    expect(decodeSourceRawEnvelope(decision.sourceRaw ?? "")).toEqual({
      listing: '{"postId":"9586"}',
      detail: czNsSbirkaRecordedPage("9586"),
    });
  });

  test("a stored entry replays to the decision the crawl built", async () => {
    const decision = built("19679");
    const replayed = await czNsSbirkaAdapter.reparseStoredRaw?.({
      raw: new TextEncoder().encode(decision.sourceRaw ?? ""),
      contentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
      caseNumber: decision.caseNumber,
      sourceDocumentId: "19679",
      language: decision.language,
      court: decision.court,
      ecli: decision.ecli ?? null,
      decisionDate: decision.decisionDate ?? null,
      decisionType: decision.decisionType ?? null,
      sourceUrl: decision.sourceUrl ?? null,
      documentUrl: decision.documentUrl ?? null,
      metadata: decision.metadata,
    });
    const parsed =
      replayed?.type === "parsed"
        ? replayed.result
        : panic("the stored entry did not replay");
    expect(parsed.rawHash).toBe(decision.rawHash);
    expect(parsed.caseNumber).toBe(decision.caseNumber);
  });

  test("an entry with no docket anywhere is labelled by its post id", () => {
    const decision = buildCzNsSbirkaDecision({
      postId: "1",
      detailHtml:
        "<h1>Rozhodnutí Nejvyššího soudu ze dne 23. 11. 1967</h1><table class='content-table'></table>",
    });
    expect(observed(decision?.court)).toBe("Nejvyšší soud");
    expect(observed(decision?.caseNumber)).toBe("1");
    expect(observed(decision?.caseNumberIsPlaceholder)).toBe(true);
    expect(observed(decision?.metadata["caseNumberReading"])).toBe(
      "placeholder",
    );
    expect(
      buildCzNsSbirkaDecision({ postId: "1", detailHtml: "<p></p>" }),
    ).toBeNull();
  });
});

describe("dockets and language", () => {
  test.each([
    ["6 Cz 90/70", "6 Cz 90/70", [], "grammar"],
    ["Cpjn 38/98", "Cpjn 38/98", [], "grammar"],
    ["Tpjn 300/2000", "Tpjn 300/2000", [], "grammar"],
    ["S 296/99", "S 296/99", [], "grammar"],
    [
      "29 NSCR 55/2019, 29 NSCR 111/2019",
      "29 NSCR 55/2019",
      ["29 NSCR 111/2019"],
      "grammar",
    ],
    ["25 Co 498, 499/97", "25 Co 498, 499/97", [], "as-stated"],
    ["Kr I 4/19", "Kr I 4/19", [], "as-stated"],
  ] as const)("%s", (stated, caseNumber, additional, reading) => {
    expect(czNsSbirkaDockets(stated)).toMatchObject({
      caseNumber,
      additionalCaseNumbers: additional,
      reading,
    });
  });

  test("a sheet number is split off the docket", () => {
    expect(czNsSbirkaDockets("Pls 7/66-1")).toMatchObject({
      caseNumber: "Pls 7/66",
      sheetNumber: "1",
    });
  });

  test("the language is the text's, Czech where the text does not say", () => {
    expect(
      czNsSbirkaLanguageOf(["Podľa názoru súdu, ktorý je podľa zákona"]),
    ).toBe("sk");
    expect(
      czNsSbirkaLanguageOf(["Podle názoru soudu, který je podle zákona"]),
    ).toBe("cs");
    expect(czNsSbirkaLanguageOf(["Č. 32"])).toBe("cs");
  });
});

// ── The walk ─────────────────────────────────────────────

type Served = { url: string };

const sitemapXml = (entries: readonly { id: string; lastmod: string }[]) =>
  `<?xml version="1.0" encoding="UTF-8"?><urlset>${entries
    .map(
      ({ id, lastmod }) =>
        `<url><loc>${czNsSbirkaEntryUrl(id)}</loc><lastmod>${lastmod}</lastmod></url>`,
    )
    .join("")}</urlset>`;

const indexXml = (count: number) => {
  const collections = Array.from(
    { length: count },
    (_, index) =>
      `<sitemap><loc>https://sbirka.nsoud.cz/collection-sitemap${index === 0 ? "" : String(index + 1)}.xml</loc></sitemap>`,
  ).join("");
  return `<?xml version="1.0" encoding="UTF-8"?><sitemapindex><sitemap><loc>https://sbirka.nsoud.cz/post-sitemap.xml</loc></sitemap>${collections}</sitemapindex>`;
};

type Script = {
  sitemaps: readonly string[];
  detail?: (postId: string) => Response;
};

const urlOf = (input: string | URL | Request): string => {
  if (typeof input === "string") {
    return input;
  }
  return input instanceof URL ? input.href : input.url;
};

/** Script the site and record every request the walk sent. */
const stubSite = ({ sitemaps, detail }: Script): Served[] => {
  const served: Served[] = [];
  const page = czNsSbirkaRecordedPage("9586");
  testFetchState.set(
    asFetchMock(async (input: string | URL | Request) => {
      const url = urlOf(input);
      served.push({ url });
      const sitemap = /collection-sitemap(\d*)\.xml$/u.exec(url);
      if (url.endsWith("/sitemap_index.xml")) {
        return await Promise.resolve(new Response(indexXml(sitemaps.length)));
      }
      if (sitemap !== null) {
        const position = sitemap[1] === "" ? 0 : Number(sitemap[1]) - 1;
        const body = sitemaps[position];
        return await Promise.resolve(
          body === undefined
            ? new Response("", { status: 404 })
            : new Response(body),
        );
      }
      const postId = /\/sbirka\/(\d+)\/$/u.exec(url)?.[1];
      if (postId !== undefined) {
        return await Promise.resolve(
          detail?.(postId) ??
            new Response(page, {
              headers: { "Content-Type": "text/html; charset=UTF-8" },
            }),
        );
      }
      return await Promise.resolve(new Response("", { status: 404 }));
    }),
  );
  return served;
};

const entries = (from: number, count: number, day = "2026-11-05") =>
  Array.from({ length: count }, (_, index) => ({
    id: String(from + index),
    lastmod: `${day}T07:${String(Math.floor(index / 60)).padStart(2, "0")}:${String(index % 60).padStart(2, "0")}+00:00`,
  }));

const cursorOf = (page: Result<{ nextCursor: string | null }, unknown>) => {
  if (!Result.isOk(page) || page.value.nextCursor === null) {
    return panic("the page did not advance");
  }
  const parsed: unknown = JSON.parse(page.value.nextCursor);
  return isRecord(parsed) ? parsed : panic("the cursor is not an object");
};

const detailRequests = (served: readonly Served[]) =>
  served.filter(({ url }) => url.includes("/sbirka/"));

describe("the sitemap walk", () => {
  test("reads the recorded index and newest sitemap", async () => {
    const index = readCzNsSbirkaSitemapIndex(
      await recorded("cz-ns-sbirka-sitemap-index.xml.gz"),
    );
    expect(index).toHaveLength(10);
    expect(index.at(0)).toBe("https://sbirka.nsoud.cz/collection-sitemap.xml");
    expect(index.at(1)).toBe("https://sbirka.nsoud.cz/collection-sitemap2.xml");
    expect(index.at(-1)).toBe(
      "https://sbirka.nsoud.cz/collection-sitemap10.xml",
    );
    const read = readCzNsSbirkaSitemap(
      await recorded("cz-ns-sbirka-collection-sitemap10.xml.gz"),
      "https://sbirka.nsoud.cz/collection-sitemap10.xml",
    );
    const sitemap = Result.isOk(read) ? read.value : panic("unreadable");
    expect(sitemap).toHaveLength(832);
    const times = sitemap.map(({ lastmod }) => Date.parse(lastmod));
    expect(times).toEqual(times.toSorted((left, right) => left - right));
  });

  test("a first page reads the first entries and stops after them", async () => {
    const served = stubSite({ sitemaps: [sitemapXml(entries(100, 25))] });
    const page = await czNsSbirkaFetchPage(null);
    expect(Result.isOk(page) && page.value.decisions).toHaveLength(
      CZ_NS_SBIRKA_PAGE_SIZE,
    );
    expect(detailRequests(served)).toHaveLength(CZ_NS_SBIRKA_PAGE_SIZE);
    const last = entries(100, 25).at(CZ_NS_SBIRKA_PAGE_SIZE - 1);
    expect(cursorOf(page)).toEqual({
      version: 1,
      sitemap: 0,
      after: { postId: last?.id, lastmod: last?.lastmod },
    });
  });

  test("at the newest entry a page reads the index and the last sitemap only", async () => {
    const listed = entries(100, 3);
    const served = stubSite({ sitemaps: [sitemapXml(listed)] });
    const tip = listed.at(-1) ?? panic("no entries");
    const cursor = encodeCzNsSbirkaCursor({
      version: 1,
      sitemap: 0,
      after: { postId: tip.id, lastmod: tip.lastmod },
    });
    const page = await czNsSbirkaFetchPage(cursor);
    expect(Result.isOk(page) && page.value.decisions).toEqual([]);
    expect(Result.isOk(page) && page.value.nextCursor).toBe(cursor);
    expect(served.map(({ url }) => url)).toEqual([
      "https://sbirka.nsoud.cz/sitemap_index.xml",
      "https://sbirka.nsoud.cz/collection-sitemap.xml",
    ]);
  });

  test("an entry the publisher edits moves past the cursor and is read again", async () => {
    const listed = entries(100, 3);
    const tip = listed.at(-1) ?? panic("no entries");
    const edited = { id: "7", lastmod: "2026-11-06T08:00:00+00:00" };
    const served = stubSite({ sitemaps: [sitemapXml([...listed, edited])] });
    const page = await czNsSbirkaFetchPage(
      encodeCzNsSbirkaCursor({
        version: 1,
        sitemap: 0,
        after: { postId: tip.id, lastmod: tip.lastmod },
      }),
    );
    expect(detailRequests(served).map(({ url }) => url)).toEqual([
      czNsSbirkaEntryUrl("7"),
    ]);
    expect(cursorOf(page)["after"]).toEqual({
      postId: "7",
      lastmod: edited.lastmod,
    });
  });

  test("a sitemap read to its end gives way to the next", async () => {
    const first = entries(100, 2, "2026-01-01");
    const second = entries(200, 2, "2026-02-01");
    const served = stubSite({
      sitemaps: [sitemapXml(first), sitemapXml(second)],
    });
    const end = first.at(-1) ?? panic("no entries");
    const page = await czNsSbirkaFetchPage(
      encodeCzNsSbirkaCursor({
        version: 1,
        sitemap: 0,
        after: { postId: end.id, lastmod: end.lastmod },
      }),
    );
    expect(detailRequests(served).map(({ url }) => url)).toEqual(
      second.map(({ id }) => czNsSbirkaEntryUrl(id)),
    );
    expect(cursorOf(page)["sitemap"]).toBe(1);
  });

  test("an entry the publisher withdrew is skipped", async () => {
    stubSite({
      sitemaps: [sitemapXml(entries(100, 2))],
      detail: (postId) =>
        postId === "100"
          ? new Response("", { status: 404 })
          : new Response(czNsSbirkaRecordedPage("9586")),
    });
    const page = await czNsSbirkaFetchPage(null);
    expect(
      Result.isOk(page) &&
        page.value.decisions.map(({ sourceDocumentId }) => sourceDocumentId),
    ).toEqual(["101"]);
  });

  test("one unreadable entry leaves the others readable, and a heading without a text row is unread", async () => {
    const served = stubSite({
      sitemaps: [sitemapXml(entries(100, 3))],
      detail: (postId) => {
        if (postId === "100") {
          return new Response(
            "<html><body><h1>Przerwa techniczna</h1></body></html>",
          );
        }
        return new Response(
          postId === "101"
            ? CZ_NS_SBIRKA_HEADING_ONLY_FIXTURE
            : czNsSbirkaRecordedPage("9586"),
        );
      },
    });
    const page = (await czNsSbirkaFetchPage(null)).unwrap();
    expect(page.unreadItems).toMatchObject([
      {
        listing: { sourceDocumentId: "100", isListingOnly: true },
        outcome: { type: "unavailable" },
      },
      {
        listing: { sourceDocumentId: "101", isListingOnly: true },
        outcome: { type: "unavailable" },
      },
    ]);
    expect(
      page.decisions.map(({ sourceDocumentId }) => sourceDocumentId),
    ).toEqual(["102"]);
    expect(detailRequests(served)).toHaveLength(3);
  });

  test("an unkeyable entry is a failed read instead of a counted omission", async () => {
    testFetchState.set(
      asFetchMock(async () => new Response(czNsSbirkaRecordedPage("9586"))),
    );
    const read = await readCzNsSbirkaEntry("invalid", "held-cursor", undefined);
    expect(read.isErr() && read.error).toMatchObject({
      stopKind: "adapter_error",
      cursor: "held-cursor",
      message: "Collection listing invalid could not be keyed",
    });
  });

  test.each(CZ_NS_SBIRKA_RECORDINGS)(
    "recorded entry %s passes the detail reader with its original fingerprint",
    async (postId) => {
      const body = czNsSbirkaRecordedPage(postId);
      testFetchState.set(asFetchMock(async () => new Response(body)));
      const read = (
        await readCzNsSbirkaEntry(postId, null, undefined)
      ).unwrap();
      const parsedRecording =
        buildCzNsSbirkaDecision({ postId, detailHtml: body }) ??
        panic("Expected the captured collection entry");
      expect(read).toEqual({ type: "built", decision: parsedRecording });
    },
  );

  test.each(CZ_NS_SBIRKA_RECORDINGS)(
    "recorded entry %s without its text row is unread",
    async (postId) => {
      const $ = load(czNsSbirkaRecordedPage(postId));
      const row = $(".detail-section__table-heading").closest("tr");
      expect(row).toHaveLength(1);
      row.remove();
      const body = $.html();
      testFetchState.set(asFetchMock(async () => new Response(body)));
      const read = (
        await readCzNsSbirkaEntry(postId, null, undefined)
      ).unwrap();
      expect(read).toMatchObject({
        type: "unread",
        read: { type: "unavailable" },
      });
    },
  );

  test.each(CZ_NS_SBIRKA_RECORDINGS)(
    "recorded entry %s with an empty text cell is built without a document",
    async (postId) => {
      const $ = load(czNsSbirkaRecordedPage(postId));
      const heading = $(".detail-section__table-heading");
      const cell = heading.closest("td");
      expect(cell).toHaveLength(1);
      cell.empty().append(heading);
      const body = $.html();
      testFetchState.set(asFetchMock(async () => new Response(body)));
      const read = (
        await readCzNsSbirkaEntry(postId, null, undefined)
      ).unwrap();
      if (read.type !== "built") {
        panic("Expected the entry with an empty text cell to be built");
      }
      expect(observed(read.decision.sourceDocumentId)).toBe(postId);
      expect(read.decision.fulltext).toBeUndefined();
      expect(hasUsableAst(read.decision.documentAst)).toBe(false);
    },
  );

  test("a verified challenge stops the source before the next collection entry", async () => {
    const served = stubSite({
      sitemaps: [sitemapXml(entries(100, 2))],
      detail: () =>
        new Response(null, { headers: { "cf-mitigated": "challenge" } }),
    });
    const page = await czNsSbirkaFetchPage(null);
    expect(page.isErr() && page.error).toMatchObject({
      refusalScope: "source",
      stopKind: "publisher_refusal",
    });
    expect(detailRequests(served).map(({ url }) => url)).toEqual([
      czNsSbirkaEntryUrl("100"),
    ]);
  });

  test.each(["empty response with Retry-After", "document refusal"] as const)(
    "reconciles an entry with %s without requesting its suffix",
    async (response) => {
      const served = stubSite({
        sitemaps: [sitemapXml(entries(100, 2))],
        detail: () =>
          response === "empty response with Retry-After"
            ? new Response(null, { headers: { "Retry-After": "30" } })
            : new Response(null, { status: 403 }),
      });
      const page = (await czNsSbirkaFetchPage(null)).unwrap();
      expect(page.decisions).toEqual([]);
      expect(page.itemBuildFailures).toEqual([]);
      expect(page.unreadItems).toMatchObject([
        {
          listing: { sourceDocumentId: "100", isListingOnly: true },
          outcome:
            response === "empty response with Retry-After"
              ? {
                  type: "unavailable",
                  cause: {
                    kind: "thrown",
                    error: { stopKind: "publisher_refusal" },
                  },
                }
              : { type: "refused", scope: "document", status: 403 },
        },
      ]);
      expect(detailRequests(served).map(({ url }) => url)).toEqual([
        czNsSbirkaEntryUrl("100"),
      ]);
      expect(JSON.parse(page.nextCursor ?? "")).toMatchObject({
        after: { postId: "100" },
      });
    },
  );

  test("a page that could not be read fails the cycle, cursor untouched", async () => {
    const served = stubSite({
      sitemaps: [sitemapXml(entries(100, 3))],
      detail: () => new Response("", { status: 503 }),
    });
    const page = await czNsSbirkaFetchPage(null);
    expect(Result.isError(page)).toBe(true);
    expect(detailRequests(served)).toHaveLength(1);
  });

  test("a rate-limit refusal stops the source after one request", async () => {
    const served = stubSite({
      sitemaps: [sitemapXml(entries(100, 3))],
      detail: () => new Response("", { status: 429 }),
    });
    const page = await czNsSbirkaAdapter.fetchPage(null, {});
    expect(detailRequests(served)).toHaveLength(1);
    expect(Result.isError(page) && page.error.stopKind).toBe(
      INGESTION_STOP_KIND.PUBLISHER_REFUSAL,
    );
  });

  test("a cursor this adapter does not write is refused", async () => {
    stubSite({ sitemaps: [sitemapXml(entries(100, 1))] });
    const page = await czNsSbirkaFetchPage('{"version":2}');
    expect(Result.isError(page)).toBe(true);
  });

  test("the total is every entry the sitemaps list", async () => {
    stubSite({
      sitemaps: [sitemapXml(entries(100, 3)), sitemapXml(entries(200, 2))],
    });
    expect(
      await czNsSbirkaAdapter.getTotalCount(new AbortController().signal),
    ).toEqual({ type: "count", total: 5, basis: "own-listing" });
  });
});

describe("reconciliation by collection year", () => {
  test("slices walk from the Vážný volumes through every year", () => {
    const { firstSlice, nextSlice, previousSlice, sliceOf } =
      czNsSbirkaAdapter.reconciliation;
    expect(firstSlice).toBe(CZ_NS_SBIRKA_VAZNY_SLICE);
    expect(nextSlice(CZ_NS_SBIRKA_VAZNY_SLICE)).toBe("1956");
    expect(nextSlice("1970")).toBe("1971");
    expect(previousSlice("1956")).toBe(CZ_NS_SBIRKA_VAZNY_SLICE);
    expect(previousSlice(CZ_NS_SBIRKA_VAZNY_SLICE)).toBeNull();
    expect(sliceOf(new Date("2026-11-18T09:00:00Z"))).toBe("2026");
    expect([CZ_NS_SBIRKA_VAZNY_SLICE, "1956"].toSorted()).toEqual([
      CZ_NS_SBIRKA_VAZNY_SLICE,
      "1956",
    ]);
  });

  test("a slice is the archive's own year term, page by page", () => {
    expect(czNsSbirkaSliceUrl("1971", 0)).toBe(
      "https://sbirka.nsoud.cz/year-collection/rok-1971/",
    );
    expect(czNsSbirkaSliceUrl("1971", 4)).toBe(
      "https://sbirka.nsoud.cz/year-collection/rok-1971/strana/5/",
    );
    expect(czNsSbirkaSliceUrl(CZ_NS_SBIRKA_VAZNY_SLICE, 0)).toBe(
      "https://sbirka.nsoud.cz/year-collection/vazny/",
    );
  });

  test("the recorded archive page lists its entries and its page count", async () => {
    const page = readCzNsSbirkaArchivePage(
      await recorded("cz-ns-sbirka-archive-rok-1971.html.gz"),
    );
    expect(page.postIds).toEqual([
      "9733",
      "9735",
      "9736",
      "9729",
      "9603",
      "9732",
      "9596",
    ]);
    expect(page.lastPage).toBe(22);
  });

  test("a listed page keys its entries by post id; a year with no term lists nothing", async () => {
    const archive = await recorded("cz-ns-sbirka-archive-rok-1971.html.gz");
    testFetchState.set(
      asFetchMock(
        async (input: string | URL | Request) =>
          await Promise.resolve(
            urlOf(input).includes("rok-1971")
              ? new Response(archive)
              : new Response("", { status: 404 }),
          ),
      ),
    );
    const { listSlicePage, revisionOf } = czNsSbirkaAdapter.reconciliation;
    const listed = await listSlicePage({ slice: "1971", page: 0 });
    expect(listed.totalPages).toBe(22);
    expect(listed.items.at(0)).toEqual({
      identity: { type: "document", sourceDocumentId: "9733" },
      payload: { postId: "9733" },
    });
    expect(revisionOf({ postId: "9733" })).toEqual({ postId: "9733" });
    expect(await listSlicePage({ slice: "1958", page: 0 })).toEqual({
      items: [],
      totalPages: 0,
    });
  });
});

describe("the stored collection entry", () => {
  test("reads back from the row's metadata as the adapter wrote it", () => {
    const decision = built("9586");
    const cloned: unknown = structuredClone(decision.metadata);
    const stored = isRecord(cloned)
      ? cloned
      : panic("metadata is not an object");
    expect(Object.keys(stored)).toContain(CZ_NS_COLLECTION_METADATA_KEY);
    expect(readStoredCzNsCollectionEntry(stored)?.number).toBe("9");
    expect(readStoredCzNsCollectionEntry({})).toBeNull();
    expect(
      readStoredCzNsCollectionEntry({
        [CZ_NS_COLLECTION_METADATA_KEY]: { postId: 1 },
      }),
    ).toBeNull();
  });

  test("extra unlabelled table rows are counted as unmapped publisher fields", async () => {
    const inspectHtml = async (detailHtml: string) => {
      const reports: unknown[] = [];
      await inspectPublisherFieldCoverage({
        adapterKey: ADAPTER_KEYS.CZ_NS_SBIRKA,
        inventory: czNsSbirkaAdapter.sourceFields,
        result: {
          sourceDocumentId: "99999",
          sourceRaw: encodeSourceRawEnvelope({
            listing: '{"postId":"99999"}',
            detail: detailHtml,
          }),
        },
        report: (...args) => {
          reports.push(args);
        },
      });
      return reports;
    };

    expect(await inspectHtml(czNsSbirkaRecordedPage("9586"))).toEqual([]);

    const baseTable =
      `<h1>Rozhodnutí Nejvyššího soudu ze dne 01.01.2004, sp. zn. Ts 1/2003</h1>` +
      `<table class="content-table"><tbody>` +
      `<tr><td>Soud:</td><td>Nejvyšší soud</td></tr>` +
      `<tr><td></td><td><div class="detail-section__table-heading"><span>Sbírkový text rozhodnutí</span></div><p>Text A.</p></td></tr>`;

    const oneExtra = await inspectHtml(
      `${baseTable}<tr><td></td><td><p>Text B.</p></td></tr></tbody></table>`,
    );
    expect(oneExtra).toEqual([
      [
        PUBLISHER_FIELD_COVERAGE_EVENT.UNMAPPED,
        expect.objectContaining({
          adapterKey: ADAPTER_KEYS.CZ_NS_SBIRKA,
          sourceDocumentId: "99999",
          recordCount: 1,
          unmappedFieldCount: 1,
          retainedRaw: true,
        }),
      ],
    ]);

    const twoExtra = await inspectHtml(
      `${baseTable}<tr><td></td><td><p>Text B.</p></td></tr>` +
        `<tr><td></td><td><div class="detail-section__table-heading"><span>Sbírkový text rozhodnutí</span></div><p>Text C.</p></td></tr></tbody></table>`,
    );
    expect(twoExtra).toEqual([
      [
        PUBLISHER_FIELD_COVERAGE_EVENT.UNMAPPED,
        expect.objectContaining({
          adapterKey: ADAPTER_KEYS.CZ_NS_SBIRKA,
          sourceDocumentId: "99999",
          recordCount: 1,
          unmappedFieldCount: 2,
          retainedRaw: true,
        }),
      ],
    ]);
  });

  test("crawlPage logs each edition post without text and emits a per-run count", async () => {
    const pageOf = (body: string) =>
      `<!doctype html><html><body><div class="detail-section">` +
      `<h1>Stanovisko Nejvyššího soudu ze dne 10. 5. 2025, sp. zn. 1 Ts 42/2025</h1>` +
      `<table class="content-table"><tbody>` +
      `<tr><td>Soud:</td><td>Nejvyšší soud</td></tr>` +
      `<tr><td>Datum rozhodnutí:</td><td>10. 5. 2025</td></tr>` +
      `<tr><td>Spisová značka:</td><td>1 Ts 42/2025</td></tr>` +
      `<tr><td>Typ rozhodnutí:</td><td>stanovisko</td></tr>` +
      `<tr><td></td><td><div class="detail-section__table-heading"><span>Sbírkový text rozhodnutí</span></div>${body}</td></tr>` +
      `</tbody></table></div></body></html>`;
    const sectionDetail = pageOf(
      `<p>Č. 5</p><p>OBSAH<br>I. Úvod<br>II. Rozbor<br>III. Závěr</p>` +
        `<p>I. Úvod</p><p>Úvod.</p><p>II. Rozbor</p><p>1. Vznik</p><p>Tajný obsah.</p><p>III. Závěr</p><p>Konec.</p>`,
    );
    const completeDetail = pageOf(
      `<p>Č. 5</p><p>OBSAH<br>I. Úvod<br>II. Rozbor<br>III. Závěr</p>` +
        `<p>I. Úvod</p><p>1. Vznik</p><p>2. Zánik</p>` +
        `<p>II. Rozbor</p><p>1. Vznik</p><p>Text 1.</p><p>2. Zánik</p><p>Text 2.</p>` +
        `<p>III. Závěr</p><p>Konec.</p>`,
    );
    const singleDetail = pageOf(`<p>Běžné rozhodnutí.</p>`);
    const detailByPostId: Record<string, string> = {
      "100": sectionDetail,
      "101": completeDetail,
    };
    stubSite({
      sitemaps: [sitemapXml(entries(100, 3))],
      detail: (postId) =>
        new Response(detailByPostId[postId] ?? singleDetail, {
          headers: { "Content-Type": "text/html; charset=UTF-8" },
        }),
    });

    const warnSpy = spyOn(logger, "warn").mockImplementation(() => undefined);
    const infoSpy = spyOn(logger, "info").mockImplementation(() => undefined);
    try {
      const page = await czNsSbirkaFetchPage(null);
      expect(Result.isOk(page) && page.value.decisions).toHaveLength(3);
      const keptCalls = infoSpy.mock.calls.filter(
        ([event]) => event === CZ_NS_SBIRKA_MAIN_READING_KEPT_EVENT,
      );
      expect(warnSpy.mock.calls.map(([event]) => event)).not.toContain(
        CZ_NS_SBIRKA_MAIN_READING_KEPT_EVENT,
      );
      expect(keptCalls).toEqual([
        [
          CZ_NS_SBIRKA_MAIN_READING_KEPT_EVENT,
          {
            source: ADAPTER_KEYS.CZ_NS_SBIRKA,
            postId: "100",
            reason: "section-edition",
          },
        ],
        [
          CZ_NS_SBIRKA_MAIN_READING_KEPT_EVENT,
          {
            source: ADAPTER_KEYS.CZ_NS_SBIRKA,
            postId: "101",
            reason: "complete-edition",
          },
        ],
      ]);
      const countCalls = infoSpy.mock.calls.filter(
        ([event]) => event === CZ_NS_SBIRKA_MAIN_READING_RUN_COUNT_EVENT,
      );
      expect(countCalls).toEqual([
        [
          CZ_NS_SBIRKA_MAIN_READING_RUN_COUNT_EVENT,
          {
            source: ADAPTER_KEYS.CZ_NS_SBIRKA,
            runKind: "crawl-page",
            count: 2,
            sectionCount: 1,
            completeCount: 1,
            visited: 3,
          },
        ],
      ]);
    } finally {
      warnSpy.mockRestore();
      infoSpy.mockRestore();
    }
  });
});
