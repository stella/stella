import { afterEach, describe, expect, jest, test } from "bun:test";

import { restoreRealTimers } from "@stll/property-testing/fake-timers";

import { lookupCzInsolvencyProceeding } from "./index.js";
import type {
  EntityCheckSubject,
  EntityCheckUnavailableReason,
} from "./result.js";
import { runEntityCheck } from "./run.js";

// Fixtures are ISIR_CUZK_WS responses captured on 2026-09-26, with the
// party particulars replaced by invented ones:
//   isir-company-found*.xml   IČO 99300516, a company in reorganisation
//   isir-company-clear.xml    IČO 89644255, no proceedings (WS2)
//   isir-person-clear.xml     a fictitious name and birth date (WS2)
//   isir-invalid-combination  a first name without a surname (WS1)
//   isir-soap-fault.xml       an out-of-range relevance cap (HTTP 500)
//   isir-outage-page.html     the register's "system unavailable" page
// and ADIS rozhraniCRPDPH responses captured the same day, rewritten alike:
//   adis-vat-payer-clear.xml   DIČ CZ89644255, a reliable VAT payer
//   adis-unreliable-payer.xml  DIČ CZ00001236, a published unreliable payer
//   adis-not-found.xml         a DIČ the VAT register does not hold

const FIXTURE_DIR = new URL("__fixtures__/", import.meta.url);
const fixture = async (name: string): Promise<string> =>
  await Bun.file(new URL(name, FIXTURE_DIR)).text();

type Reply = {
  body: string | ReadableStream<Uint8Array>;
  status?: number;
  contentType?: string;
};
type RecordedRequest = {
  url: string;
  body: string;
  soapAction: string | null;
  contentType: string | null;
};

// The registry validates each request against its schema's element sequence,
// so the envelopes are pinned exactly, order included.
const isirEnvelope = (criteria: string) =>
  `<?xml version="1.0" encoding="UTF-8"?><soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:typ="http://isirws.cca.cz/types/"><soapenv:Header/><soapenv:Body><typ:getIsirWsCuzkDataRequest>${criteria}</typ:getIsirWsCuzkDataRequest></soapenv:Body></soapenv:Envelope>`;

let restoreFetch: () => void = () => {
  // replaced by stubFetch
};

afterEach(() => {
  restoreRealTimers();
  restoreFetch();
});

/** Answer each request in turn; record what was sent. */
const stubFetch = (replies: readonly (Reply | Error)[]): RecordedRequest[] => {
  const requests: RecordedRequest[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (input: URL | Request | string, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      requests.push({
        url,
        body: typeof init?.body === "string" ? init.body : "",
        soapAction: new Headers(init?.headers).get("SOAPAction"),
        contentType: new Headers(init?.headers).get("Content-Type"),
      });
      const reply = replies.at(requests.length - 1);
      if (reply === undefined) {
        throw new Error(`Unexpected request #${requests.length}`);
      }
      if (reply instanceof Error) {
        throw reply;
      }
      return new Response(reply.body, {
        status: reply.status ?? 200,
        headers: {
          "Content-Type": reply.contentType ?? "text/xml;charset=UTF-8",
        },
      });
    },
    { preconnect: original.preconnect },
  );
  restoreFetch = () => {
    globalThis.fetch = original;
  };
  return requests;
};

const INSOLVENT_COMPANY: EntityCheckSubject = {
  type: "company-id",
  value: "99300516",
};
const HEALTHY_COMPANY: EntityCheckSubject = {
  type: "company-id",
  value: "89644255",
};

const soapBody = (inner: string): string =>
  `<?xml version='1.0' encoding='UTF-8'?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><ns2:getIsirWsCuzkDataResponse xmlns:ns2="http://isirws.cca.cz/types/">${inner}</ns2:getIsirWsCuzkDataResponse></soap:Body></soap:Envelope>`;

const errorCodeBody = (code: string): string =>
  soapBody(`<stav><kodChyby>${code}</kodChyby><textChyby>x</textChyby></stav>`);

/** Run a check that must produce an outcome rather than an error. */
const check = async (
  options: Omit<Parameters<typeof runEntityCheck>[0], "observer">,
) => (await runEntityCheck({ ...options, observer: "unobserved" })).unwrap();

/** The phase of the first insolvency finding, or null for any other outcome. */
const firstPhase = (result: Awaited<ReturnType<typeof check>>) =>
  result.status === "found" && result.kind === "cz-insolvency"
    ? result.findings[0].phase
    : null;

describe("Czech insolvency check", () => {
  test("reports a company in reorganisation as found, with its pending proceeding", async () => {
    const found = await fixture("isir-company-found.xml");
    const pending = await fixture("isir-company-found-pending.xml");
    const requests = stubFetch([{ body: found }, { body: pending }]);

    const result = await check({
      kind: "cz-insolvency",
      subject: INSOLVENT_COMPANY,
    });

    expect(result.status).toBe("found");
    if (result.status !== "found") {
      return;
    }
    expect(result.sourceDataAsOf).toBe("2026-09-26T15:26:35.000Z");
    expect(result.totalMatches).toBe(1);
    expect(result.findings).toEqual([
      {
        fileNumber: "25 INS 61432/2016",
        court: "Krajský soud v Ostravě",
        phase: "ongoing",
        stateCode: "REORGANIZ",
        matchedBy: "company-id",
        debtor: {
          name: "Doubravská správa pohledávek, a.s.",
          firstName: null,
          companyId: "99300516",
          birthDate: null,
          address: "Hornosušská 412, 735 06 Karviná",
        },
        insolvencyDeclaredOn: "2016-05-09",
        insolvencyEndedOn: null,
        url: "https://isir.justice.cz/isir/ueu/evidence_upadcu_detail.do?id=7C1A05E9D3B84F62A91E40B7C25D6F18",
      },
    ]);
    // The first query covers every proceeding and caps matching at the IČO;
    // only the second one narrows to pending proceedings.
    expect(requests).toHaveLength(2);
    expect(requests.map(({ body }) => body)).toEqual([
      isirEnvelope(
        "<ic>99300516</ic><maxPocetVysledku>50</maxPocetVysledku><maxRelevanceVysledku>2</maxRelevanceVysledku>",
      ),
      isirEnvelope(
        "<ic>99300516</ic><maxPocetVysledku>50</maxPocetVysledku><filtrAktualniRizeni>T</filtrAktualniRizeni><maxRelevanceVysledku>2</maxRelevanceVysledku>",
      ),
    ]);
    for (const request of requests) {
      expect(request.soapAction).toBe('""');
      expect(request.contentType).toBe("text/xml; charset=utf-8");
    }
  });

  test("marks a proceeding ended when the pending-only query finds nothing", async () => {
    stubFetch([
      { body: await fixture("isir-company-found.xml") },
      { body: await fixture("isir-company-clear.xml") },
    ]);
    const result = await check({
      kind: "cz-insolvency",
      subject: INSOLVENT_COMPANY,
    });
    expect(firstPhase(result)).toBe("ended");
  });

  test("matches a pending proceeding by court as well as file number", async () => {
    const pending = await fixture("isir-company-found-pending.xml");
    stubFetch([
      { body: await fixture("isir-company-found.xml") },
      {
        body: pending.replace(
          "<nazevOrganizace>Krajský soud v Ostravě</nazevOrganizace>",
          "<nazevOrganizace>Krajský soud v Brně</nazevOrganizace>",
        ),
      },
    ]);
    const result = await check({
      kind: "cz-insolvency",
      subject: INSOLVENT_COMPANY,
    });
    expect(firstPhase(result)).toBe("ended");
  });

  test("leaves the phase unverified when the pending-only page is capped", async () => {
    const pending = await fixture("isir-company-found-pending.xml");
    stubFetch([
      { body: await fixture("isir-company-found.xml") },
      {
        body: pending
          .replace("<bcVec>61432</bcVec>", "<bcVec>99999</bcVec>")
          .replace(
            "<pocetVysledku>1</pocetVysledku>",
            "<pocetVysledku>60</pocetVysledku>",
          ),
      },
    ]);
    const result = await check({
      kind: "cz-insolvency",
      subject: INSOLVENT_COMPANY,
    });
    expect(firstPhase(result)).toBe("unverified");
  });

  test("keeps the findings when the pending-only query fails", async () => {
    stubFetch([
      { body: await fixture("isir-company-found.xml") },
      {
        body: await fixture("isir-outage-page.html"),
        contentType: "text/html",
      },
    ]);
    const result = await check({
      kind: "cz-insolvency",
      subject: INSOLVENT_COMPANY,
    });
    expect(firstPhase(result)).toBe("unverified");
  });

  test("reports a company without proceedings as clear after one query", async () => {
    const requests = stubFetch([
      { body: await fixture("isir-company-clear.xml") },
    ]);
    const result = await check({
      kind: "cz-insolvency",
      subject: HEALTHY_COMPANY,
    });
    expect(result).toMatchObject({
      status: "clear",
      kind: "cz-insolvency",
      subject: HEALTHY_COMPANY,
      sourceDataAsOf: null,
    });
    expect(requests).toHaveLength(1);
  });

  test("queries a person by surname, first name and birth date only", async () => {
    const requests = stubFetch([
      { body: await fixture("isir-person-clear.xml") },
    ]);
    const result = await check({
      kind: "cz-insolvency",
      subject: {
        type: "person",
        firstName: " Testovaná ",
        lastName: "Zkušební<ková>",
        birthDate: "1901-01-01",
      },
    });
    expect(result.status).toBe("clear");
    expect(requests[0]?.body).toBe(
      isirEnvelope(
        "<nazevOsoby>Zkušební&lt;ková&gt;</nazevOsoby><jmeno>Testovaná</jmeno><datumNarozeni>1901-01-01</datumNarozeni><maxPocetVysledku>50</maxPocetVysledku><vyhledatBezDiakritiky>T</vyhledatBezDiakritiky><maxRelevanceVysledku>4</maxRelevanceVysledku>",
      ),
    );
  });
});

type FailureCase = {
  name: string;
  reply: () => Promise<Reply | Error>;
  reason: EntityCheckUnavailableReason;
  detail?: string | null;
};

describe("Czech insolvency check never reports clear without an explicit empty answer", () => {
  const failures: readonly FailureCase[] = [
    {
      name: "the outage page served with HTTP 200",
      reply: async () => ({
        body: await fixture("isir-outage-page.html"),
        contentType: "text/html",
      }),
      reason: "outage-page",
    },
    {
      name: "the outage page with an XML content type",
      reply: async () => ({ body: await fixture("isir-outage-page.html") }),
      reason: "outage-page",
    },
    {
      name: "a found answer cut off mid-record",
      reply: async () => {
        const found = await fixture("isir-company-found.xml");
        return { body: found.slice(0, found.indexOf("</data>")) };
      },
      reason: "malformed-response",
    },
    {
      name: "a SOAP fault",
      reply: async () => ({
        body: await fixture("isir-soap-fault.xml"),
        status: 500,
      }),
      reason: "soap-fault",
      detail: "soap:Client",
    },
    {
      name: "a rejected parameter combination (WS1)",
      reply: async () => ({
        body: await fixture("isir-invalid-combination.xml"),
      }),
      reason: "source-error",
      detail: "WS1",
    },
    ...["WS3", "WS4", "SQL1", "SERVER1", "WS9"].map((code): FailureCase => ({
      name: `error code ${code}`,
      reply: async () => ({ body: errorCodeBody(code) }),
      reason: "source-error",
      detail: code,
    })),
    {
      name: "an empty body",
      reply: async () => ({ body: "" }),
      reason: "malformed-response",
    },
    {
      name: "a JSON body",
      reply: async () => ({ body: '{"stav":"WS2"}' }),
      reason: "malformed-response",
    },
    {
      name: "a status without a code or records",
      reply: async () => ({
        body: soapBody("<stav><pocetVysledku>0</pocetVysledku></stav>"),
      }),
      reason: "malformed-response",
    },
    {
      name: "a response without a status",
      reply: async () => ({ body: soapBody("") }),
      reason: "malformed-response",
    },
    {
      name: "records matched on a bare surname",
      reply: async () => ({
        body: (await fixture("isir-company-found.xml")).replace(
          "<relevanceVysledku>2</relevanceVysledku>",
          "<relevanceVysledku>7</relevanceVysledku>",
        ),
      }),
      reason: "malformed-response",
    },
    {
      name: "an empty-result code alongside records",
      reply: async () => ({
        body: (await fixture("isir-company-found.xml")).replace(
          "<pocetVysledku>1</pocetVysledku>",
          "<kodChyby>WS2</kodChyby><pocetVysledku>1</pocetVysledku>",
        ),
      }),
      reason: "malformed-response",
    },
    {
      name: "an empty-result answer with HTTP 503",
      reply: async () => ({
        body: await fixture("isir-company-clear.xml"),
        status: 503,
      }),
      reason: "http-error",
      detail: "503",
    },
    {
      name: "a transport failure",
      reply: async () => new TypeError("fetch failed"),
      reason: "network",
    },
    {
      name: "a timeout",
      reply: async () =>
        new DOMException("The operation timed out.", "TimeoutError"),
      reason: "timeout",
    },
  ];

  for (const failure of failures) {
    test(`${failure.name} is unavailable`, async () => {
      stubFetch([await failure.reply()]);
      const result = await check({
        kind: "cz-insolvency",
        subject: HEALTHY_COMPANY,
      });
      expect(result.status).toBe("unavailable");
      expect(result.status === "unavailable" && result.reason).toBe(
        failure.reason,
      );
      if (failure.detail !== undefined) {
        expect(result.status === "unavailable" && result.detail).toBe(
          failure.detail,
        );
      }
    });
  }

  test("no truncation of an empty or a found answer reads as clear", async () => {
    for (const name of ["isir-company-clear.xml", "isir-company-found.xml"]) {
      const complete = await fixture(name);
      for (let length = 0; length < complete.length; length += 1) {
        const truncated = complete.slice(0, length);
        stubFetch([{ body: truncated }, { body: truncated }]);
        const result = await check({
          kind: "cz-insolvency",
          subject: HEALTHY_COMPANY,
        });
        restoreFetch();
        if (result.status === "clear") {
          throw new Error(
            `${name} truncated to ${length} characters read as clear`,
          );
        }
      }
    }
  });
});

describe("Czech insolvency proceeding lookup", () => {
  // Captured from ISIR_CUZK_WS on 2026-12-02, with debtor details and link ID
  // substituted. The pending response had the same shape and values.
  const recorded = async () => await fixture("isir-file-found.xml");
  const fileNumber = "KSOS 25 INS 61432/2016";
  const lookup = async (input = fileNumber) =>
    await lookupCzInsolvencyProceeding({
      fileNumber: input,
      observer: "unobserved",
    });

  test("rejects a docket missing its court before sending SOAP", async () => {
    const requests = stubFetch([]);
    const result = await lookup("25 INS 61432/2016");

    expect(result.isErr() && result.error._tag).toBe("EntityCheckInputError");
    expect(requests).toHaveLength(0);
  });

  test("returns the exact file and its debtor, using at most two schema-ordered requests", async () => {
    const body = await recorded();
    const requests = stubFetch([{ body }, { body }]);
    const result = (await lookup()).unwrap();

    const serialized = JSON.stringify(result);
    expect(JSON.parse(serialized)).toEqual(result);
    expect(JSON.parse(serialized)).toMatchObject({
      type: "found",
      docket: {
        type: "file-number",
        courtCode: "KSOS",
        senate: 25,
        serial: 61_432,
        year: 2016,
      },
      totalMatches: 1,
      findings: [
        {
          fileNumber: "25 INS 61432/2016",
          court: "Krajský soud v Ostravě",
          phase: "ongoing",
          matchedBy: "file-number",
          stateCode: "REORGANIZ",
          debtor: {
            name: "Javornická ocelárna, a.s.",
            companyId: "00000001",
          },
          insolvencyDeclaredOn: "2016-05-09",
          insolvencyEndedOn: null,
          url: "https://isir.justice.cz/isir/ueu/evidence_upadcu_detail.do?id=F2B4471781CF4A688CF3104C85385B85",
        },
      ],
    });
    const criteria =
      "<druhVec>INS</druhVec><bcVec>61432</bcVec><rocnik>2016</rocnik><maxPocetVysledku>50</maxPocetVysledku>";
    const relevance = "<maxRelevanceVysledku>3</maxRelevanceVysledku>";
    expect(requests.map(({ body: request }) => request)).toEqual([
      isirEnvelope(criteria + relevance),
      isirEnvelope(
        `${criteria}<filtrAktualniRizeni>T</filtrAktualniRizeni>${relevance}`,
      ),
    ]);
  });

  test.each([
    { fileNumber: "KSPH 25 INS 61432/2016" },
    { fileNumber: "KSOS 26 INS 61432/2016" },
  ])(
    "excludes a record with another court or senate: $fileNumber",
    async (input) => {
      const requests = stubFetch([{ body: await recorded() }]);
      const result = (await lookup(input.fileNumber)).unwrap();
      expect(result.type).toBe("clear");
      expect(requests).toHaveLength(1);
    },
  );

  test("never clears an exact file based on a truncated broad response", async () => {
    const body = (await recorded()).replace(
      "<pocetVysledku>1</pocetVysledku>",
      "<pocetVysledku>51</pocetVysledku>",
    );
    const requests = stubFetch([{ body }]);
    const result = await lookup();
    expect(result.isErr() && result.error).toMatchObject({
      reason: "source-error",
    });
    expect(requests).toHaveLength(1);
  });

  test("treats equivalent XSD integer spellings as the same exact file", async () => {
    const body = await recorded();
    const equivalent = body
      .replace("<cisloSenatu>25", "<cisloSenatu>025")
      .replace("<bcVec>61432", "<bcVec>+0061432")
      .replace("<rocnik>2016", "<rocnik>02016")
      .replace("<relevanceVysledku>3", "<relevanceVysledku>+03");
    expect(equivalent).not.toBe(body);
    stubFetch([{ body: equivalent }, { body }]);
    expect((await lookup()).unwrap()).toMatchObject({
      type: "found",
      findings: [{ fileNumber: "25 INS 61432/2016", phase: "ongoing" }],
    });
  });

  test("matches a branch court across equivalent publisher punctuation", async () => {
    const body = await recorded();
    const headCourt = "Krajský soud v Ostravě";
    const branchCourt = `${headCourt} – pobočka v Olomouci`;
    const branch = body.replace(headCourt, () => branchCourt);
    const pending = body.replace(
      headCourt,
      () => `${headCourt}   -pobočka v Olomouci`,
    );
    stubFetch([{ body: branch }, { body: pending }]);
    expect((await lookup("KSOL 25 INS 61432/2016")).unwrap()).toMatchObject({
      type: "found",
      docket: { courtCode: "KSOL" },
      findings: [{ court: branchCourt, phase: "ongoing" }],
    });
  });

  test.each([
    [
      "missing court",
      "<nazevOrganizace>Krajský soud v Ostravě</nazevOrganizace>",
      "",
    ],
    ["unknown court", "Krajský soud v Ostravě", "Neznámý soud"],
    ["wrong year", "<rocnik>2016", "<rocnik>2017"],
    ["fractional senate", "<cisloSenatu>25", "<cisloSenatu>25.0"],
    ["repeated sign", "<cisloSenatu>25", "<cisloSenatu>++25"],
    ["mixed signs", "<cisloSenatu>25", "<cisloSenatu>+-25"],
    ["negative senate", "<cisloSenatu>25", "<cisloSenatu>-25"],
    ["overflowing senate", "<cisloSenatu>25", "<cisloSenatu>2147483648"],
    ["wrong relevance", "<relevanceVysledku>3", "<relevanceVysledku>2"],
    ["underreported count", "<pocetVysledku>1", "<pocetVysledku>0"],
  ])(
    "rejects ambiguous upstream data: %s",
    async (_label, original, changed) => {
      const body = await recorded();
      const ambiguous = body.replace(original, () => changed);
      expect(ambiguous).not.toBe(body);
      const requests = stubFetch([{ body: ambiguous }]);
      const result = await lookup();
      expect(result.isErr() && result.error).toMatchObject({
        reason: "malformed-response",
      });
      expect(requests).toHaveLength(1);
    },
  );

  test("retains the file when its pending-only response is truncated", async () => {
    const body = await recorded();
    const pending = body.replace("<pocetVysledku>1", "<pocetVysledku>51");
    stubFetch([{ body }, { body: pending }]);
    expect((await lookup()).unwrap()).toMatchObject({
      type: "found",
      findings: [{ phase: "unverified" }],
    });
  });

  test("returns co-debtors from the requested file", async () => {
    const body = await recorded();
    const row = /<data>.*?<\/data>/u.exec(body)?.at(0);
    if (row === undefined) {
      throw new Error("Recorded response has no debtor row");
    }
    const coDebtor = row
      .replace("Javornická ocelárna, a.s.", "Bukovské kovárny, a.s.")
      .replace("<ic>00000001", "<ic>00000002")
      .replace("<dalsiDluznikVRizeni>F", "<dalsiDluznikVRizeni>T");
    const both = body
      .replace(row, () => row + coDebtor)
      .replace("<pocetVysledku>1", "<pocetVysledku>2");
    stubFetch([{ body: both }, { body }]);
    expect((await lookup()).unwrap()).toMatchObject({
      type: "found",
      totalMatches: 2,
      findings: [
        { debtor: { name: "Javornická ocelárna, a.s." }, phase: "ongoing" },
        { debtor: { name: "Bukovské kovárny, a.s." }, phase: "ongoing" },
      ],
    });
  });
});

describe("Czech insolvency check input", () => {
  test("answers not-covered for a tax ID without querying", async () => {
    const requests = stubFetch([]);
    const result = await check({
      kind: "cz-insolvency",
      subject: { type: "tax-id", value: "CZ89644255" },
    });
    expect(result).toMatchObject({
      status: "not-covered",
      supportedSubjectTypes: ["company-id", "person"],
    });
    expect(requests).toHaveLength(0);
  });

  test("rejects a malformed subject before any request", async () => {
    const requests = stubFetch([]);
    const invalid: readonly EntityCheckSubject[] = [
      { type: "company-id", value: "99300517" },
      {
        type: "person",
        firstName: "J",
        lastName: "Ševčík",
        birthDate: "1980-01-01",
      },
      {
        type: "person",
        firstName: "Libor",
        lastName: "Ševčík",
        birthDate: "1980-02-30",
      },
      {
        type: "person",
        firstName: "Libor",
        lastName: "Ševčík",
        birthDate: "01.02.1980",
      },
      {
        type: "person",
        firstName: "Libor",
        lastName: "Ševčík",
        birthDate: "2999-01-01",
      },
    ];
    for (const subject of invalid) {
      const result = await runEntityCheck({
        observer: "unobserved",
        kind: "cz-insolvency",
        subject,
      });
      expect(result.isErr() && result.error._tag).toBe("EntityCheckInputError");
    }
    expect(requests).toHaveLength(0);
  });

  test("reports caller cancellation as an error, not an outcome", async () => {
    const controller = new AbortController();
    controller.abort(new Error("caller went away"));
    stubFetch([new DOMException("aborted", "AbortError")]);
    const result = await runEntityCheck({
      observer: "unobserved",
      kind: "cz-insolvency",
      subject: HEALTHY_COMPANY,
      signal: controller.signal,
    });
    expect(result.isErr() && result.error._tag).toBe(
      "EntityCheckCancelledError",
    );
  });
});

const adisBody = (inner: string): string =>
  `<?xml version="1.0" encoding="utf-8"?><soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/"><soapenv:Body><StatusNespolehlivySubjektRozsirenyResponse xmlns="http://adis.mfcr.cz/rozhraniCRPDPH/">${inner}</StatusNespolehlivySubjektRozsirenyResponse></soapenv:Body></soapenv:Envelope>`;

const ADIS_OK =
  '<status odpovedGenerovana="2026-09-26" statusCode="0" statusText="OK"/>';

describe("Czech VAT reliability check", () => {
  test("reads a reliable payer as clear, with its published accounts", async () => {
    const requests = stubFetch([
      { body: await fixture("adis-vat-payer-clear.xml") },
    ]);
    const result = await check({
      kind: "cz-vat-reliability",
      subject: { type: "tax-id", value: "CZ 896 44 255" },
    });

    expect(result.status).toBe("clear");
    if (result.status !== "clear" || result.kind !== "cz-vat-reliability") {
      return;
    }
    expect(result.subject).toEqual({
      type: "tax-id",
      value: "CZ89644255",
      derivedFrom: null,
    });
    expect(result.record).toMatchObject({
      subjectType: "vat-payer",
      name: "VLTAVSKÁ ENERGETIKA, A. S.",
      address:
        "Táborská 918/31, NUSLE (PRAHA 4), 14000 PRAHA 4, Česká republika",
      taxOfficeCode: "13",
    });
    expect(result.record.publishedAccounts).toHaveLength(17);
    expect(result.record.publishedAccounts).toContainEqual({
      account: "27-8270683047/0100",
      publishedOn: "2013-04-01",
      withdrawnOn: null,
    });
    expect(result.record.publishedAccounts).toContainEqual({
      account: "CZ0526000000005795643191",
      publishedOn: "2013-04-01",
      withdrawnOn: null,
    });
    expect(requests[0]?.body).toContain("<roz:dic>89644255</roz:dic>");
    expect(requests[0]?.soapAction).toBe(
      '"http://adis.mfcr.cz/rozhraniCRPDPH/getStatusNespolehlivySubjektRozsirenyV2"',
    );
  });

  test("reports a published unreliable payer as found, marking a DIČ derived from the IČO", async () => {
    stubFetch([{ body: await fixture("adis-unreliable-payer.xml") }]);
    const result = await check({
      kind: "cz-vat-reliability",
      subject: { type: "company-id", value: "00001236" },
    });
    expect(result).toMatchObject({
      status: "found",
      subject: {
        type: "tax-id",
        value: "CZ00001236",
        derivedFrom: { type: "company-id", value: "00001236" },
      },
      findings: [{ type: "unreliable-vat-payer", publishedOn: "2017-03-16" }],
      record: {
        subjectType: "vat-payer",
        name: "LIBOCHOVICKÁ ZEMĚDĚLSKÁ, A.S.",
      },
    });
  });

  test("reports a DIČ the register does not hold as not-registered, not clear", async () => {
    // The captured answer was for another DIČ; the register echoes the DIČ
    // it was asked about, so the fixture is re-addressed to this one.
    const body = (await fixture("adis-not-found.xml")).replace(
      'dic="9999999999"',
      'dic="12345679"',
    );
    stubFetch([{ body }]);
    const result = await check({
      kind: "cz-vat-reliability",
      subject: { type: "tax-id", value: "CZ12345679" },
    });
    expect(result).toMatchObject({
      status: "not-registered",
      subject: { value: "CZ12345679", derivedFrom: null },
    });
  });

  test("asks for the DIČ when one derived from an IČO is not on file", async () => {
    // A sole trader's DIČ is not CZ + IČO, so a miss says nothing about them.
    const body = (await fixture("adis-not-found.xml")).replace(
      'dic="9999999999"',
      'dic="12345679"',
    );
    stubFetch([{ body }]);
    const result = await check({
      kind: "cz-vat-reliability",
      subject: { type: "company-id", value: "12345679" },
    });
    expect(result).toMatchObject({
      status: "not-covered",
      reason: "tax-id-required",
      supportedSubjectTypes: ["tax-id"],
      subject: { value: "CZ12345679", derivedFrom: { value: "12345679" } },
    });
  });

  test("reports an unreliable person as found", async () => {
    stubFetch([
      {
        body: adisBody(
          `${ADIS_OK}<statusSubjektu typSubjektu="NESPOLEHLIVA_OSOBA" dic="89644255" nespolehlivyPlatce="NENALEZEN" datumZverejneniNespolehlivosti="2024-01-02"><nazevSubjektu>X</nazevSubjektu></statusSubjektu>`,
        ),
      },
    ]);
    const result = await check({
      kind: "cz-vat-reliability",
      subject: { type: "tax-id", value: "CZ89644255" },
    });
    expect(result).toMatchObject({
      status: "found",
      findings: [{ type: "unreliable-person", publishedOn: "2024-01-02" }],
    });
  });

  test("answers not-covered for a person without querying", async () => {
    const requests = stubFetch([]);
    const result = await check({
      kind: "cz-vat-reliability",
      subject: {
        type: "person",
        firstName: "Libor",
        lastName: "Ševčík",
        birthDate: "1980-01-01",
      },
    });
    expect(result.status).toBe("not-covered");
    expect(requests).toHaveLength(0);
  });
});

describe("Czech VAT reliability check never reports clear without an explicit answer", () => {
  const PAYER = { type: "tax-id", value: "CZ89644255" } as const;
  const entry = (attributes: string) =>
    adisBody(`${ADIS_OK}<statusSubjektu dic="89644255" ${attributes}/>`);
  const failures: readonly FailureCase[] = [
    ...["2", "3", "9"].map((code): FailureCase => ({
      name: `status code ${code}`,
      reply: async () => ({
        body: adisBody(
          `<status odpovedGenerovana="2026-09-26" statusCode="${code}" statusText="x"/>`,
        ),
      }),
      reason: "source-error",
    })),
    {
      name: "the outage page",
      reply: async () => ({
        body: await fixture("isir-outage-page.html"),
        contentType: "text/html",
      }),
      reason: "outage-page",
    },
    {
      name: "a SOAP fault",
      reply: async () => ({
        body: '<?xml version="1.0"?><soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/"><soapenv:Body><soapenv:Fault><faultcode>soapenv:Server</faultcode><faultstring>x</faultstring></soapenv:Fault></soapenv:Body></soapenv:Envelope>',
        status: 500,
      }),
      reason: "soap-fault",
    },
    {
      name: "an answer for another DIČ",
      reply: async () => ({
        body: (await fixture("adis-vat-payer-clear.xml")).replace(
          'dic="89644255"',
          'dic="89644256"',
        ),
      }),
      reason: "malformed-response",
    },
    {
      name: "no subject status",
      reply: async () => ({ body: adisBody(ADIS_OK) }),
      reason: "malformed-response",
    },
    {
      name: "no status element",
      reply: async () => ({
        body: adisBody(
          '<statusSubjektu dic="89644255" typSubjektu="PLATCE_DPH" nespolehlivyPlatce="NE"/>',
        ),
      }),
      reason: "malformed-response",
    },
    {
      name: "an unknown subject type",
      reply: async () => ({
        body: entry('typSubjektu="JINY" nespolehlivyPlatce="NE"'),
      }),
      reason: "malformed-response",
    },
    {
      name: "an unknown reliability flag",
      reply: async () => ({
        body: entry('typSubjektu="PLATCE_DPH" nespolehlivyPlatce="MOZNA"'),
      }),
      reason: "malformed-response",
    },
    {
      name: "a registered payer flagged not found",
      reply: async () => ({
        body: entry('typSubjektu="PLATCE_DPH" nespolehlivyPlatce="NENALEZEN"'),
      }),
      reason: "malformed-response",
    },
    {
      name: "an unknown subject flagged unreliable",
      reply: async () => ({
        body: entry('typSubjektu="NENALEZEN" nespolehlivyPlatce="ANO"'),
      }),
      reason: "malformed-response",
    },
    {
      name: "a timeout",
      reply: async () =>
        new DOMException("The operation timed out.", "TimeoutError"),
      reason: "timeout",
    },
  ];

  for (const failure of failures) {
    test(`${failure.name} is unavailable`, async () => {
      stubFetch([await failure.reply()]);
      const result = await check({
        kind: "cz-vat-reliability",
        subject: PAYER,
      });
      expect(result.status).toBe("unavailable");
      expect(result.status === "unavailable" && result.reason).toBe(
        failure.reason,
      );
    });
  }

  test("no truncation of a clear answer reads as clear", async () => {
    const complete = await fixture("adis-vat-payer-clear.xml");
    for (let length = 0; length < complete.length; length += 1) {
      stubFetch([{ body: complete.slice(0, length) }]);
      const result = await check({
        kind: "cz-vat-reliability",
        subject: PAYER,
      });
      restoreFetch();
      if (result.status === "clear") {
        throw new Error(`truncated to ${length} characters read as clear`);
      }
    }
  });
});

describe("Polish VAT status check", () => {
  const subject = { type: "tax-id", value: "PL 662-163-56-37" } as const;
  const asOf = "2026-12-02";
  const requestId = "wl2-example";

  test("reads a recorded WL2 reply for an active payer and preserves the request evidence", async () => {
    const body = await fixture("pl-vat-active-payer.json");
    const requests = stubFetch([{ body, contentType: "application/json" }]);
    const result = await check({ kind: "pl-vat-status", subject, asOf });
    expect(result).toMatchObject({
      kind: "pl-vat-status",
      status: "clear",
      subject: { type: "tax-id", value: "6621635637", derivedFrom: null },
      vatRegistration: {
        vatStatus: "active",
        publisherRequestId: expect.any(String),
        requestedDate: asOf,
      },
    });
    expect(requests.map(({ url }) => url)).toEqual([
      "https://wykazpodatnikowvat.mf.gov.pl/api2/status/nip/6621635637?date=2026-12-02",
    ]);
  });

  test.each([
    { code: "B", status: "not-registered" },
    { code: "N", status: "not-registered" },
    { code: "Z", status: "clear" },
    { code: "I", status: "unavailable" },
    { code: "D", status: "unavailable" },
    { code: "X", status: "unavailable" },
    { code: "P", status: "unavailable" },
  ])(
    "returns $status for the publisher status $code",
    async ({ code, status }) => {
      stubFetch([
        {
          body: JSON.stringify({
            result: {
              subject: {
                nip: "6621635637",
                requestedDate: "02-12-2026",
                requestId,
                statusCode: code,
              },
            },
          }),
        },
      ]);
      const result = await check({ kind: "pl-vat-status", subject, asOf });
      expect(result.status).toBe(status);
      if (result.status === "not-registered") {
        expect(result.vatRegistration).toEqual({
          publisherRequestId: requestId,
          requestedDate: asOf,
          vatStatus: code === "B" ? "not-listed" : "not-registered",
        });
      }
      if (result.status === "clear") {
        expect(result.vatRegistration).toEqual({
          publisherRequestId: requestId,
          requestedDate: asOf,
          vatStatus: "exempt",
        });
      }
    },
  );

  test.each([
    { nip: "1111111111" },
    { requestedDate: "01-12-2026" },
    { requestId: "" },
  ])(
    "refuses a positive status without matching evidence (%j)",
    async (override) => {
      stubFetch([
        {
          body: JSON.stringify({
            result: {
              subject: {
                nip: "6621635637",
                requestedDate: "02-12-2026",
                requestId,
                statusCode: "C",
                ...override,
              },
            },
          }),
        },
      ]);
      expect(
        await check({ kind: "pl-vat-status", subject, asOf }),
      ).toMatchObject({
        status: "unavailable",
        reason: "malformed-response",
      });
    },
  );

  test("reports a stalled WL2 response body as a timeout", async () => {
    // Without a buffer the stream is pulled only once the body is being read.
    const reading = Promise.withResolvers<null>();
    stubFetch([
      {
        body: new ReadableStream<Uint8Array>(
          {
            pull: () => {
              reading.resolve(null);
            },
          },
          { highWaterMark: 0 },
        ),
      },
    ]);
    jest.useFakeTimers();
    const pending = check({ kind: "pl-vat-status", subject, asOf });
    await reading.promise;
    // The idle deadline fires at three seconds, before the request's own.
    const armed = jest.getTimerCount();
    jest.advanceTimersByTime(2999);
    expect(jest.getTimerCount()).toBe(armed);
    jest.advanceTimersByTime(1);
    expect(jest.getTimerCount()).toBe(armed - 1);
    expect(await pending).toMatchObject({
      status: "unavailable",
      reason: "timeout",
    });
  });

  test("rejects a future or impossible date and an invalid NIP before fetching", async () => {
    const requests = stubFetch([]);
    for (const [taxId, date] of [
      ["6621635637", "2099-12-02"],
      ["6621635637", "2026-02-31"],
      ["6621635638", asOf],
    ] as const) {
      const result = await runEntityCheck({
        kind: "pl-vat-status",
        subject: { type: "tax-id", value: taxId },
        asOf: date,
        observer: "unobserved",
      });
      expect(result.isErr()).toBe(true);
    }
    expect(requests).toEqual([]);
  });

  test("reports an unavailable publisher budget without sending a request", async () => {
    const requests = stubFetch([]);
    const result = await check({
      kind: "pl-vat-status",
      subject,
      asOf,
      reserveRequest: async () => false,
    });
    expect(result).toMatchObject({
      status: "unavailable",
      detail: "request-budget",
    });
    expect(requests).toEqual([]);
  });
});
