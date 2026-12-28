import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import { AdapterFetchError } from "@stll/case-law-ingestion-core/adapter-fetch-error";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import { publisherGateClosedPageError } from "@stll/case-law-ingestion-core/publisher-page";
import { PublisherGateClosedError } from "@stll/case-law-ingestion-core/publisher-request-gate-hook";

import { createSkCollectionConnector } from "@/api/handlers/case-law/ingestion/adapters/sk-collections";
import {
  advanceSkCourtIndexRun as advanceSkCourtIndexRunOn,
  joinSkCourtIndex,
  nextSkCourtIndexPage,
  readSavedSkCourtIndexRun,
  readSkCourtIndexPage,
  reportSkCourtIndex,
  SK_COURT_INDEX_PAGE_SIZE,
  startSkCourtIndexRun,
} from "@/api/handlers/case-law/ingestion/adapters/sk-court-index";
import {
  readAbsent,
  type ReadOutcome,
  readPresent,
  readRefused,
  readUnavailable,
} from "@/api/lib/errors/read-outcome";
import type {
  SkCourtIndexHeldDecision,
  SkCourtIndexRun,
} from "@/api/lib/legal-search/sk-collection-enrichment";

// Synthetic records in the publisher's shape; no published text.
const OWN_SENTENCE = "Vlastná veta A.";
const COLLECTION_SENTENCE = "Zbierková veta A.";
const LINK = "https://example.org/synthetic-signed-link";

const publisherRecord = (index: number) => {
  const ics = String(9_600_000_000 + index);
  return {
    ecli: `ECLI:SK:NSSSR:2024:${ics}.1`,
    spis: `7Ssk/${index}/2024`,
    spis1stupna: `1S/${index}/2023`,
    ics,
    senat: "7Ssk",
    datumrozhodnutia: "2024-02-29T00:00:00+00:00",
    sud1stupna: "Súd A",
    forma: "Rozsudok",
    sposobvybavenia: "Výsledok A",
    rsos: "N",
    votum_anonymizovane: null,
    pravna_veta: OWN_SENTENCE,
    ZR_pravna_veta: COLLECTION_SENTENCE,
    ZR_znacka: "7/2024",
    ZR: "A",
    pdf_size_bytes: 1,
    pdf_zr_size_bytes: 1,
    us_zmienka: false,
    us_spis: null,
    hesla_pre_evidenciu: ["heslo a", "heslo b"],
    keywords_clean: ["heslo a", "heslo b"],
    rozhodnutie_vydane_podla: "§ 1 zákona A",
    dotknute_hmotnopravne_ustanovenia: null,
    dotknute_procesnopravne_ustanovenia: "§ 2 zákona B",
    is_special_senat: false,
    is_zbierkove: true,
    has_pravna_veta: true,
    is_preskumane_us: false,
    has_rsos: false,
    score: null,
    highlights: [],
    case_law_citations: [
      {
        text_section: "reasoning",
        identifier_type: "eu_case_number",
        identifier_value: "C-1/00",
        normalized_value: "C-1/00",
      },
    ],
    pdf_url: LINK,
    pdf_zr_url: LINK,
  };
};

type PublisherRecord = Record<string, unknown>;

const records = (count: number): PublisherRecord[] =>
  Array.from({ length: count }, (_, index) => publisherRecord(index + 1));

/** The publisher's own offset paging over whatever the list holds now. */
const answer = (list: readonly PublisherRecord[], page: number) => ({
  items: list.slice(
    (page - 1) * SK_COURT_INDEX_PAGE_SIZE,
    page * SK_COURT_INDEX_PAGE_SIZE,
  ),
  page,
  perPage: SK_COURT_INDEX_PAGE_SIZE,
  total: list.length,
  hasMore: page * SK_COURT_INDEX_PAGE_SIZE < list.length,
  total_relation: "eq",
  took_ms: 1,
  timed_out: false,
});

const READ_ON = "2026-01-02";

const advanceSkCourtIndexRun = (
  run: SkCourtIndexRun,
  page: Parameters<typeof advanceSkCourtIndexRunOn>[1],
) => advanceSkCourtIndexRunOn(run, page, { readOn: READ_ON });

const pageOf = (value: unknown) =>
  readSkCourtIndexPage(value) ?? panic("The synthetic page must be readable");

/** Walk to a settled run; `listAt` is the publisher's list at each request. */
const walk = (listAt: (request: number) => readonly PublisherRecord[]) => {
  let run = startSkCourtIndexRun();
  for (let request = 1; request <= 100; request++) {
    const page = nextSkCourtIndexPage(run);
    if (page === null) {
      return run;
    }
    const answered = pageOf(answer(listAt(request), page));
    // A page repeated from the saved run changes nothing.
    const saved =
      readSavedSkCourtIndexRun(structuredClone(run)) ??
      panic("Every state the walk reaches must load again");
    run = advanceSkCourtIndexRun(run, answered);
    expect(advanceSkCourtIndexRun(saved, answered)).toEqual(run);
  }
  return panic("The walk must settle");
};

const completeRun = (list: readonly PublisherRecord[]) => {
  const run = walk(() => list);
  return run.status === "complete" ? run : panic("The run must complete");
};

const heldOf = (index: number): SkCourtIndexHeldDecision => {
  const { ecli, spis, ics } = publisherRecord(index);
  return {
    id: `held-${index}`,
    adapterKey: ADAPTER_KEYS.SK_COURTS,
    ecli,
    docket: spis,
    fileNumber: ics,
    decisionDate: "2024-02-29",
    corpusMirrorStatus: "settled",
  };
};

describe("court index records", () => {
  test("reads the stated fields and names the source of each sentence", () => {
    const run = completeRun(records(1));
    const {
      pdf_url: _pdf,
      pdf_zr_url: _collectionPdf,
      ...row
    } = publisherRecord(1);
    expect(run.entries).toEqual([
      {
        status: "read",
        row,
        record: {
          ecli: "ECLI:SK:NSSSR:2024:9600000001.1",
          docket: "7Ssk/1/2024",
          fileNumber: "9600000001",
          decisionDate: "2024-02-29",
          panel: "7Ssk",
          form: "Rozsudok",
          outcome: "Výsledok A",
          originCourt: "Súd A",
          originDocket: "1S/1/2023",
          keywords: { source: "court-index", values: ["heslo a", "heslo b"] },
          issuedUnder: "§ 1 zákona A",
          substantiveProvisions: null,
          proceduralProvisions: "§ 2 zákona B",
          citedCases: [
            {
              section: "reasoning",
              type: "eu_case_number",
              stated: "C-1/00",
              normalized: "C-1/00",
            },
          ],
          collection: { status: "published", number: "7/2024" },
          constitutionalReview: { status: "not-stated" },
          legalSentences: [
            { source: "court-index-decision", text: OWN_SENTENCE },
            { source: "court-index-collection", text: COLLECTION_SENTENCE },
          ],
          separateOpinion: "not-stated",
          chamber: "ordinary",
        },
      },
    ]);
    expect(JSON.stringify(run)).not.toContain(LINK);
    const report = JSON.stringify(reportSkCourtIndex(run, []));
    expect(report).not.toContain(OWN_SENTENCE);
    expect(report).not.toContain(COLLECTION_SENTENCE);
  });

  test("keeps every field of a read row but its signed links", () => {
    const signed =
      "https://www.nssud.sk/wp-json/nssud/v1/rozhodnutia/pdf/synthetic.signature";
    const stated = {
      ...publisherRecord(1),
      votum_anonymizovane: "Separate opinion marker A",
      nove_pole: { hodnota: "A", zoznam: [1, null, "B"] },
    };
    const run = completeRun([
      {
        ...stated,
        nove_pole: {
          ...stated.nove_pole,
          odkaz: signed,
          zoznam: [1, null, signed, "B"],
        },
        pdf_novy_url: signed,
      },
    ]);
    const { pdf_url: _pdf, pdf_zr_url: _collectionPdf, ...row } = stated;
    expect(run.entries).toMatchObject([{ status: "read" }]);
    expect(run.entries.map((entry) => "row" in entry && entry.row)).toEqual([
      row,
    ]);
    expect(run.unknownFields).toEqual(["nove_pole", "pdf_novy_url"]);
    expect(JSON.stringify(run)).not.toContain("signature");
  });

  test("names unreadable and unknown fields without their values", () => {
    const run = completeRun([
      { ...publisherRecord(1), datumrozhodnutia: "2023-02-29T00:00:00+00:00" },
      { ...publisherRecord(2), ZR_znacka: null, nove_pole: "hidden-value" },
      { ...publisherRecord(3), ics: "1" },
      { ...publisherRecord(4), has_pravna_veta: false },
    ]);
    expect(run.unknownFields).toEqual(["nove_pole"]);
    expect(
      run.entries.map((entry) =>
        entry.status === "unreadable" ? entry.fields : null,
      ),
    ).toEqual([
      ["datumrozhodnutia"],
      ["ZR_znacka"],
      ["ics"],
      ["has_pravna_veta"],
    ]);
    expect(JSON.stringify(run)).not.toContain("hidden-value");
  });
});

describe("court index walk", () => {
  const LIST = records(SK_COURT_INDEX_PAGE_SIZE * 2 + 5);
  const added = publisherRecord(9999);

  test.each([1, SK_COURT_INDEX_PAGE_SIZE, SK_COURT_INDEX_PAGE_SIZE + 1])(
    "completes after two passes over %d records",
    (count) => {
      expect(completeRun(records(count)).entries).toHaveLength(count);
    },
  );

  test("an unchanged total does not hide a replaced record", () => {
    // The first record leaves and one joins the end after page one was read,
    // so the record at the page boundary is never listed.
    const shifted = [...LIST.slice(1), added];
    expect(walk((request) => (request === 1 ? LIST : shifted))).toMatchObject({
      status: "incomplete",
      defect: "listing-shifted",
      pass: "verify",
    });
  });

  test("a changed membership or total at any request ends incomplete", () => {
    const changes = {
      removed: LIST.slice(1),
      prepended: [added, ...LIST],
      appended: [...LIST, added],
      replaced: [...LIST.slice(1), added],
      movedForward: [added, ...LIST.slice(0, -1)],
    };
    for (const changed of Object.values(changes)) {
      // Six requests: three pages, listed twice.
      for (let from = 2; from <= 6; from++) {
        const run = walk((request) => (request < from ? LIST : changed));
        expect(run.status).toBe("incomplete");
        expect(run).not.toHaveProperty("entries");
      }
    }
  });

  test("a reordering with the same members loses nothing and completes", () => {
    // Between the passes, so both list every member once.
    const run = walk((request) => (request <= 3 ? LIST : LIST.toReversed()));
    expect(run).toMatchObject({
      status: "complete",
      total: LIST.length,
      completedOn: READ_ON,
    });
  });

  test("a repeated or unidentified record ends incomplete", () => {
    expect(walk(() => [publisherRecord(1), publisherRecord(1)])).toMatchObject({
      defect: "duplicate-ecli",
    });
    expect(
      walk(() => [publisherRecord(1), { ...publisherRecord(2), ecli: null }]),
    ).toMatchObject({ defect: "unidentified-record" });
  });

  test("refuses an answer that is not the requested page", () => {
    const run = startSkCourtIndexRun();
    for (const changed of [
      { page: 2 },
      { perPage: 25 },
      { items: LIST.slice(0, 3) },
      { hasMore: false },
    ]) {
      expect(
        advanceSkCourtIndexRun(run, pageOf({ ...answer(LIST, 1), ...changed })),
      ).toMatchObject({ status: "incomplete", defect: "unexpected-page" });
    }
    const collected = advanceSkCourtIndexRun(run, pageOf(answer(LIST, 1)));
    expect(collected.status).toBe("collecting");
    expect(
      advanceSkCourtIndexRun(
        advanceSkCourtIndexRun(collected, pageOf(answer(LIST, 2))),
        pageOf({ ...answer(LIST, 3), hasMore: true }),
      ),
    ).toMatchObject({
      status: "incomplete",
      defect: "unexpected-page",
      page: 3,
    });
    for (const changed of [
      { timed_out: true },
      { hasMore: undefined },
      { total_relation: "gte" },
      { total: 0 },
    ]) {
      expect(
        readSkCourtIndexPage({ ...answer(LIST, 1), ...changed }),
      ).toBeUndefined();
    }
  });
});

describe("saved court index run", () => {
  const LIST = records(SK_COURT_INDEX_PAGE_SIZE * 2 + 5);
  const runs: SkCourtIndexRun[] = [startSkCourtIndexRun()];
  for (let request = 0; request < 6; request++) {
    const run = runs.at(-1) ?? panic("A walk starts with a run");
    const page = nextSkCourtIndexPage(run) ?? panic("Six pages are read");
    runs.push(advanceSkCourtIndexRun(run, pageOf(answer(LIST, page))));
  }

  test("loads every state the walk writes", () => {
    expect(runs.map(({ status }) => status)).toEqual([
      "not-started",
      "collecting",
      "collecting",
      "verifying",
      "verifying",
      "verifying",
      "complete",
    ]);
    for (const run of runs) {
      expect(readSavedSkCourtIndexRun(structuredClone(run))).toEqual(run);
    }
  });

  test("refuses every state saved by another version", () => {
    for (const run of runs) {
      expect(
        readSavedSkCourtIndexRun({ ...run, version: run.version + 1 }),
      ).toBeUndefined();
    }
  });

  test("refuses entries, verified decisions, page or total that disagree", () => {
    for (const run of runs) {
      if (run.status === "not-started" || run.status === "incomplete") {
        continue;
      }
      const first = run.entries.at(0);
      const broken: unknown[] = [
        { ...run, entries: run.entries.slice(1) },
        { ...run, entries: [first, ...run.entries.slice(0, -1)] },
        {
          ...run,
          entries: [
            { ...first, row: { ...publisherRecord(1), forma: "Uznesenie" } },
            ...run.entries.slice(1),
          ],
        },
      ];
      if (run.status !== "complete") {
        broken.push(
          { ...run, nextPage: run.nextPage + 1 },
          { ...run, nextPage: 4 },
        );
      }
      if (run.status !== "collecting") {
        broken.push({ ...run, total: run.total + 1 });
      }
      if (run.status === "verifying") {
        broken.push({ ...run, verified: [...run.verified, "unlisted"] });
      }
      if (run.status === "verifying" && run.verified.length > 0) {
        broken.push(
          { ...run, verified: ["unlisted", ...run.verified.slice(1)] },
          {
            ...run,
            verified: [run.verified.at(1), ...run.verified.slice(1)],
          },
        );
      }
      for (const value of broken) {
        expect(readSavedSkCourtIndexRun(value)).toBeUndefined();
      }
    }
  });
});

describe("court index join", () => {
  const { entries } = completeRun(records(1));
  const held = heldOf(1);
  const join = (...decisions: SkCourtIndexHeldDecision[]) =>
    joinSkCourtIndex(entries, decisions).at(0);

  test("matches one decision on the whole ECLI and all three cross-checks", () => {
    expect(join(held, heldOf(2))).toMatchObject({
      status: "matched",
      decisionId: "held-1",
    });
    expect(join({ ...held, docket: "7 Ssk 1/2024" })?.status).toBe("matched");
  });

  test.each([
    { field: "docket", change: { docket: "7Ssk/2/2024" } },
    { field: "fileNumber", change: { fileNumber: "1" } },
    { field: "fileNumber", change: { fileNumber: null } },
    { field: "decisionDate", change: { decisionDate: "2024-03-01" } },
    { field: "decisionDate", change: { decisionDate: null } },
  ])("reports a disagreeing $field", ({ field, change }) => {
    expect(join({ ...held, ...change })).toMatchObject({
      status: "conflicting",
      disagreements: [{ field }],
    });
  });

  test("reports several holders of one ECLI", () => {
    expect(join(held, { ...held, id: "other" })).toMatchObject({
      status: "ambiguous",
      ecli: held.ecli,
      decisionIds: ["held-1", "other"],
    });
  });

  test("another source's row is reported apart and never matches", () => {
    const other = { ...held, id: "other", adapterKey: "sk-us" };
    const holder = {
      ecli: held.ecli,
      decisionId: "other",
      adapterKey: "sk-us",
    };
    expect(join(other)).toMatchObject({
      status: "held-by-other-source",
      held: [holder],
    });
    expect(join(other, held)).toMatchObject({
      status: "matched",
      decisionId: "held-1",
    });
    // Another source's sibling says nothing about the portal's ECLI.
    expect(
      join({ ...other, ecli: "ECLI:SK:NSSSR:2024:9600000001.2" })?.status,
    ).toBe("not-held");
    const report = reportSkCourtIndex(completeRun(records(1)), [held, other]);
    expect(report.counts.matched).toBe(1);
    expect(report.otherSourceHolders).toMatchObject([holder]);
  });

  test("never joins across the ECLI counter", () => {
    const sibling = { ...held, ecli: "ECLI:SK:NSSSR:2024:9600000001.2" };
    expect(join(sibling)).toMatchObject({
      status: "ecli-differs",
      held: [{ decisionId: "held-1", ecli: sibling.ecli }],
    });
    expect(join({ ...held, ecli: null })?.status).toBe("ecli-differs");
    // Listed by the index itself, the sibling is another decision.
    const both = completeRun([
      publisherRecord(1),
      { ...publisherRecord(1), ecli: sibling.ecli },
    ]);
    expect(
      joinSkCourtIndex(both.entries, [sibling]).map(({ status }) => status),
    ).toEqual(["not-held", "matched"]);
  });

  test("the report accounts for every record of the run", () => {
    const run = completeRun([
      ...records(SK_COURT_INDEX_PAGE_SIZE + 3),
      { ...publisherRecord(500), forma: null },
    ]);
    const report = reportSkCourtIndex(run, [heldOf(1), heldOf(2)]);
    expect(report.outcomes).toHaveLength(run.total);
    expect(report.counts).toEqual({
      matched: 2,
      ambiguous: 0,
      conflicting: 0,
      "ecli-differs": 0,
      "held-by-other-source": 0,
      "not-held": SK_COURT_INDEX_PAGE_SIZE + 1,
      unreadable: 1,
    });
    expect(report.outcomes.at(2)).toEqual({
      status: "not-held",
      ecli: "ECLI:SK:NSSSR:2024:9600000003.1",
      docket: "7Ssk/3/2024",
      fileNumber: "9600000003",
      decisionDate: "2024-02-29",
      form: "Rozsudok",
    });
  });
});

describe("court index connector", () => {
  type Request = NonNullable<
    Parameters<typeof createSkCollectionConnector>[0]["request"]
  >;
  const connect = (request: Request) =>
    createSkCollectionConnector({ status: "enabled", request });
  const start = startSkCourtIndexRun();

  test("requests nothing when disabled, settled or saved by another version", async () => {
    const forbidden: Request = () => panic("Network must not be reached");
    const disabled = createSkCollectionConnector({
      status: "disabled",
      request: forbidden,
    });
    expect((await disabled.readIndexPage({ run: start })).unwrap()).toEqual({
      status: "disabled",
    });
    const run = completeRun(records(1));
    const enabled = connect(forbidden);
    expect((await enabled.readIndexPage({ run })).unwrap()).toEqual({
      status: "advanced",
      run,
    });
    expect(
      (await enabled.readIndexPage({ run: { ...start, version: 0 } })).unwrap(),
    ).toEqual({ status: "version-differs", version: 0 });
  });

  test("walks both passes, asking robots once at the start of each", async () => {
    const list = records(SK_COURT_INDEX_PAGE_SIZE + 1);
    const requested: string[] = [];
    const connector = connect(async (options) => {
      if (options.method !== "POST") {
        requested.push("robots");
        return readAbsent("http-404");
      }
      expect(options.url).toBe(
        "https://www.nssud.sk/wp-json/nssud/v1/rozhodnutia/search",
      );
      const { page, sort } = v.parse(
        v.object({ page: v.number(), sort: v.string() }),
        JSON.parse(options.body),
      );
      expect(sort).toBe("date_asc");
      requested.push(`page ${page}`);
      return readPresent(Response.json(answer(list, page)));
    });
    let run: SkCourtIndexRun = start;
    while (nextSkCourtIndexPage(run) !== null) {
      const read = (await connector.readIndexPage({ run })).unwrap();
      run = read.status === "advanced" ? read.run : panic("Must advance");
    }
    expect(run.status).toBe("complete");
    expect(requested).toEqual([
      "robots",
      "page 1",
      "page 2",
      "robots",
      "page 1",
      "page 2",
    ]);
  });

  test("stops before the index when robots disallows it", async () => {
    const connector = connect(async ({ method }) =>
      method === "GET"
        ? readPresent(new Response("User-agent: *\nDisallow: /wp-json/"))
        : panic("A disallowed index must not be requested"),
    );
    expect((await connector.readIndexPage({ run: start })).unwrap()).toEqual({
      status: "robots-denied",
    });
  });

  test("a resumed run asks robots again before its next page", async () => {
    const list = records(SK_COURT_INDEX_PAGE_SIZE + 1);
    const saved = advanceSkCourtIndexRun(
      start,
      readSkCourtIndexPage(answer(list, 1)) ?? panic("Must be a page"),
    );
    expect(nextSkCourtIndexPage(saved)).toBe(2);
    const requested: string[] = [];
    const connector = connect(async ({ method, url }) => {
      requested.push(new URL(url).pathname);
      return method === "GET"
        ? readPresent(new Response("User-agent: *\nDisallow: /wp-json/"))
        : panic("A disallowed index must not be requested");
    });
    // A settled run asks nothing, so the resumed one still has to.
    await connector.readIndexPage({ run: completeRun(records(1)) });
    expect(requested).toEqual([]);
    expect((await connector.readIndexPage({ run: saved })).unwrap()).toEqual({
      status: "robots-denied",
    });
    expect(requested).toEqual(["/robots.txt"]);
  });

  test("a failed or unrecognised answer is an error, never an advanced run", async () => {
    const answers: (() => ReadOutcome<Response>)[] = [
      () => readUnavailable({ kind: "status", status: 503 }),
      () => readPresent(new Response("<html></html>")),
      () => readPresent(new Response("{")),
      () => readPresent(Response.json({ code: "rest_error" })),
    ];
    for (const respond of answers) {
      const connector = connect(async ({ method }) =>
        method === "GET" ? readAbsent("http-404") : respond(),
      );
      expect((await connector.readIndexPage({ run: start })).isErr()).toBe(
        true,
      );
    }
  });
});

describe("court index documents", () => {
  type Request = NonNullable<
    Parameters<typeof createSkCollectionConnector>[0]["request"]
  >;
  const NOW = Date.UTC(2026, 11, 22, 12);
  const PDF_PATH = "/wp-json/nssud/v1/rozhodnutia/pdf/";
  const linkFor = (ecli: string, expiresAt: number, signature: string) =>
    `https://www.nssud.sk${PDF_PATH}${Buffer.from(
      JSON.stringify({ ecli, exp: Math.floor(expiresAt / 1000) }),
    ).toString("base64url")}.${signature}`;
  const linked = (index: number, signature = "synthetic") => {
    const record = publisherRecord(index);
    return {
      ...record,
      pdf_url: linkFor(record.ecli, NOW + 3_600_000, signature),
    };
  };
  const ecliAt = (index: number) => publisherRecord(index).ecli;
  const run = completeRun(records(SK_COURT_INDEX_PAGE_SIZE + 2));

  /** Serves the list's pages and every signed document it is asked for. */
  const serve =
    (list: () => readonly PublisherRecord[], requested: string[]): Request =>
    async (options) => {
      if (options.method === "POST") {
        const { page } = v.parse(
          v.object({ page: v.number() }),
          JSON.parse(options.body),
        );
        requested.push(`page ${page}`);
        return readPresent(Response.json(answer(list(), page)));
      }
      const { pathname } = new URL(options.url);
      if (pathname === "/robots.txt") {
        requested.push("robots");
        return readAbsent("http-404");
      }
      requested.push("document");
      return readPresent(
        new Response(`%PDF-${pathname.split(".").at(-1) ?? "unsigned"}`),
      );
    };
  const list = (signature?: string) =>
    Array.from({ length: SK_COURT_INDEX_PAGE_SIZE + 2 }, (_, index) =>
      linked(index + 1, signature),
    );
  const textOf = (outcome: { status: string; bytes?: Uint8Array }) =>
    new TextDecoder().decode(outcome.bytes);

  test("takes the link from the record's own page and keeps it for that page", async () => {
    const requested: string[] = [];
    const connector = createSkCollectionConnector({
      status: "enabled",
      now: () => NOW,
      request: serve(() => list(), requested),
    });
    for (const index of [SK_COURT_INDEX_PAGE_SIZE + 1, 202]) {
      const read = await connector.readDecisionPdf({
        run,
        ecli: ecliAt(index),
      });
      expect(textOf(read.unwrap())).toBe("%PDF-synthetic");
    }
    expect(requested).toEqual(["robots", "page 2", "document", "document"]);
  });

  test("asks for a fresh link once the held one is about to expire", async () => {
    let now = NOW;
    let signature = "first";
    const requested: string[] = [];
    const connector = createSkCollectionConnector({
      status: "enabled",
      now: () => now,
      request: serve(
        () =>
          list(signature).map((record) => ({
            ...record,
            pdf_url: linkFor(record.ecli, now + 3_600_000, signature),
          })),
        requested,
      ),
    });
    const read = async () =>
      textOf(
        (await connector.readDecisionPdf({ run, ecli: ecliAt(1) })).unwrap(),
      );
    expect(await read()).toBe("%PDF-first");
    now += 3_500_000;
    signature = "second";
    expect(await read()).toBe("%PDF-second");
    expect(requested.filter((entry) => entry === "page 1")).toHaveLength(2);
  });

  test("a record without a document, or moved, is not read", async () => {
    const requested: string[] = [];
    const [first, second, ...rest] = list();
    const connector = createSkCollectionConnector({
      status: "enabled",
      now: () => NOW,
      request: serve(
        () => [
          { ...first, pdf_url: null },
          { ...second, ecli: ecliAt(900), pdf_url: null },
          ...rest,
        ],
        requested,
      ),
    });
    const statusOf = async (ecli: string) =>
      (await connector.readDecisionPdf({ run, ecli })).unwrap().status;
    expect(await statusOf(ecliAt(1))).toBe("no-document");
    expect(await statusOf(ecliAt(2))).toBe("not-listed");
    expect(await statusOf("ECLI:SK:NSSSR:2024:1.1")).toBe("not-listed");
    expect(requested).not.toContain("document");
  });

  test.each([
    ["no link", "not a link"],
    ["a link whose claims cannot be read", `${LINK}-other-form`],
    ["a link to another decision", linkFor(ecliAt(3), NOW + 3_600_000, "x")],
  ])("a record given %s is a failed read", async (_, pdfUrl) => {
    const requested: string[] = [];
    const [first, second, ...rest] = list();
    const connector = createSkCollectionConnector({
      status: "enabled",
      now: () => NOW,
      request: serve(
        () => [first ?? {}, { ...second, pdf_url: pdfUrl }, ...rest],
        requested,
      ),
    });
    const read = async (index: number) =>
      await connector.readDecisionPdf({ run, ecli: ecliAt(index) });
    expect((await read(2)).isErr()).toBe(true);
    expect((await read(1)).unwrap().status).toBe("read");
    expect(requested.filter((entry) => entry === "document")).toHaveLength(1);
  });

  test("requests nothing when disabled and no document when robots disallows it", async () => {
    const disabled = createSkCollectionConnector({
      status: "disabled",
      request: () => panic("Network must not be reached"),
    });
    expect(
      (await disabled.readDecisionPdf({ run, ecli: ecliAt(1) })).unwrap(),
    ).toEqual({ status: "disabled" });
    const denied = createSkCollectionConnector({
      status: "enabled",
      request: async ({ method }) =>
        method === "GET"
          ? readPresent(new Response(`User-agent: *\nDisallow: ${PDF_PATH}`))
          : panic("A disallowed document must not be looked up"),
    });
    expect(
      (await denied.readDecisionPdf({ run, ecli: ecliAt(1) })).unwrap(),
    ).toEqual({ status: "robots-denied" });
  });

  test("asks robots about the search and about each document's own path", async () => {
    const readUnder = async (
      disallowed: string,
      indexes: readonly number[],
    ) => {
      const requested: string[] = [];
      const answerWith = serve(() => list(), requested);
      const connector = createSkCollectionConnector({
        status: "enabled",
        now: () => NOW,
        request: async (options) =>
          options.url.endsWith("/robots.txt")
            ? readPresent(
                new Response(`User-agent: *\nDisallow: ${disallowed}`),
              )
            : await answerWith(options),
      });
      const statuses: string[] = [];
      for (const index of indexes) {
        const read = await connector.readDecisionPdf({
          run,
          ecli: ecliAt(index),
        });
        statuses.push(read.unwrap().status);
      }
      return { requested, statuses };
    };
    expect(
      await readUnder("/wp-json/nssud/v1/rozhodnutia/search", [1]),
    ).toEqual({ requested: [], statuses: ["robots-denied"] });
    // The second link comes from the page the first one was read on.
    const own = new URL(linkFor(ecliAt(2), NOW + 3_600_000, "synthetic"));
    expect(await readUnder(own.pathname, [1, 2])).toEqual({
      requested: ["page 1", "document"],
      statuses: ["read", "robots-denied"],
    });
  });

  test.each(["/robots.txt", "/search", PDF_PATH])(
    "a refusal at %s stays a refusal and names no link",
    async (refusedPath) => {
      const SECRET = "synthetic-signature";
      const refusals: {
        httpStatus: number | null;
        answer: (url: string) => ReadOutcome<Response>;
      }[] = [
        ...([401, 403, 451] as const).map((status) => ({
          httpStatus: status,
          answer: () =>
            readRefused<Response>({
              status,
              scope: "document",
              cause: { kind: "http-status", retryAfter: null },
            }),
        })),
        {
          httpStatus: 429,
          answer: (url) => {
            throw new AdapterFetchError({
              message: `Refused ${url}`,
              adapterKey: ADAPTER_KEYS.SK_COURTS,
              cursor: null,
              httpStatus: 429,
            });
          },
        },
        {
          httpStatus: null,
          // The hold an earlier refusal left; the request was not sent.
          answer: () => {
            throw publisherGateClosedPageError(
              ADAPTER_KEYS.SK_COURTS,
              new PublisherGateClosedError({
                message: "Held",
                gateId: "ris-bka",
                opensAtEpochMs: NOW,
                reason: "refusal-pause",
              }),
            );
          },
        },
      ];
      for (const { answer: refuse, httpStatus } of refusals) {
        const requested: string[] = [];
        const answerWith = serve(() => list(SECRET), requested);
        const connector = createSkCollectionConnector({
          status: "enabled",
          now: () => NOW,
          request: async (options) =>
            options.url.includes(refusedPath)
              ? refuse(options.url)
              : await answerWith(options),
        });
        const read = await connector.readDecisionPdf({ run, ecli: ecliAt(1) });
        expect(read.unwrap()).toEqual({
          status: "publisher-refused",
          httpStatus,
        });
      }
    },
  );

  test("a failed read never names the signed link", async () => {
    const SECRET = "synthetic-signature";
    const failures: ((url: string) => ReadOutcome<Response>)[] = [
      () => readUnavailable({ kind: "status", status: 503 }),
      () => readPresent(new Response("<html></html>")),
      (url) => panic(`refused ${url}`),
    ];
    for (const fail of failures) {
      const requested: string[] = [];
      const answerPage = serve(() => list(SECRET), requested);
      const connector = createSkCollectionConnector({
        status: "enabled",
        now: () => NOW,
        request: async (options) =>
          options.url.includes(PDF_PATH)
            ? fail(options.url)
            : await answerPage(options),
      });
      const read = await connector.readDecisionPdf({ run, ecli: ecliAt(1) });
      expect(read.isErr()).toBe(true);
      expect(Bun.inspect(read, { depth: 10 })).not.toContain(SECRET);
    }
  });
});
