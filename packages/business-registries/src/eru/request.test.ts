import { panic, type Result } from "better-result";
import { describe, expect, test } from "bun:test";

import {
  EruRateLimitedError,
  EruSourceRefusedError,
  EruTooBroadError,
  EruUnavailableError,
  EruValidationError,
} from "./errors.js";
import { parseListPage } from "./parse.js";
import {
  classifyEruQuery,
  ERU_MAX_DETAIL_READS,
  eruDetailRequest,
  eruFilterRequest,
  eruListRequest,
  type EruResponse,
  type EruSearchPlan,
  planEruLicenceLookup,
  planEruSearch,
  readEruDetail,
  readEruFilterAnswer,
  readEruList,
} from "./request.js";
import type { EruLicenceSearch, EruListRow } from "./types.js";

// Fixtures are synthetic pages in the register's markup: every holder,
// identifier, address, facility, cadastre and licence number is invented.
const fixture = async (name: string): Promise<string> =>
  await Bun.file(new URL(`__fixtures__/${name}`, import.meta.url)).text();

const html = (body: string | Uint8Array, status = 200): EruResponse => ({
  status,
  headers: new Headers({ "Content-Type": "text/html; charset=UTF-8" }),
  body: typeof body === "string" ? new TextEncoder().encode(body) : body,
});

const answer = (status: number, headers: HeadersInit = {}): EruResponse => ({
  status,
  headers: new Headers(headers),
  body: new Uint8Array(0),
});

const errorOf = <T, E>(result: Result<T, E>): E =>
  result.match({
    ok: () => panic("expected an error"),
    err: (error) => error,
  });

const plan = (search: EruLicenceSearch): EruSearchPlan =>
  planEruSearch(search).unwrap();

const byIco = plan({ query: { type: "holder-ico", ico: "99000008" } });
const session = { cookie: "PHPSESSID=fake0session1" };

const rowsOf = async (
  search: EruSearchPlan,
  list: string,
): Promise<EruListRow[]> => readEruList(search, html(list)).unwrap().rows;

describe("requests", () => {
  test("the filter request posts every form field and carries no session", () => {
    const request = eruFilterRequest(byIco);
    expect(request).toMatchObject({
      url: "https://licence.eru.gov.cz/index.php?action=filter&",
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
    });
    expect(request.headers).not.toHaveProperty("Cookie");
    const body = new URLSearchParams(request.body);
    expect(body.get("SubjRegNum")).toBe("99000008");
    expect(body.get("LicId")).toBe("");
    expect(body.get("GroupId")).toBe("__ANY__");
    expect(body.get("_apply")).toBe("Filtrovat");
    expect(body.get("TezCadasterType")).toBe("CadasterId");
  });

  test("a facility filter maps to the register's form", () => {
    const body = new URLSearchParams(
      eruFilterRequest(
        plan({
          facility: {
            city: "Lhotice",
            cadastre: "Podlesí",
            licenceType: "power_generation",
            status: "granted",
            minElectricMw: 1.5,
            maxThermalMw: 20,
          },
        }),
      ).body,
    );
    expect(body.get("TezCity")).toBe("Lhotice");
    expect(body.get("GroupId")).toBe("11");
    expect(body.get("SubjName")).toBe("");
    expect(body.get("TezCadaster")).toBe("Podlesí");
    expect(body.get("TezCadasterType")).toBe("CadasterName");
    expect(body.get("SelAdProcStatusId")).toBe("Udělená licence");
    expect(body.get("TotalOutputElecFrom")).toBe("1.5");
    expect(body.get("TotalOutputThermTo")).toBe("20");
  });

  test("the list and detail requests read in the filter's session", async () => {
    expect(eruListRequest(session)).toEqual({
      url: "https://licence.eru.gov.cz/index.php?",
      method: "GET",
      headers: { Accept: "text/html", Cookie: "PHPSESSID=fake0session1" },
    });
    const [row] = await rowsOf(byIco, await fixture("list-by-ico.html"));
    expect(row && eruDetailRequest(row, session)).toMatchObject({
      url: "https://licence.eru.gov.cz/detail.php?lic-id=119900011&sequence=",
      method: "GET",
      headers: { Cookie: "PHPSESSID=fake0session1" },
    });
  });
});

describe("readEruFilterAnswer", () => {
  test("reads the session from the redirect to the list", () => {
    expect(
      readEruFilterAnswer(
        answer(302, {
          Location: "/index.php?",
          "Set-Cookie": "PHPSESSID=fake0session1; path=/; HttpOnly",
        }),
      ).unwrap(),
    ).toEqual(session);
  });

  test.each([
    ["a page instead of a redirect", answer(200)],
    ["a redirect without a session", answer(302, { Location: "/index.php?" })],
    [
      "a redirect to another origin",
      answer(302, {
        Location: "https://example.test/index.php?",
        "Set-Cookie": "PHPSESSID=abc; path=/",
      }),
    ],
  ])("refuses %s", (_case, response) => {
    const error = errorOf(readEruFilterAnswer(response));
    expect(error).toBeInstanceOf(EruUnavailableError);
    expect(error).toMatchObject({ retryable: false });
  });

  test("types the register's refusals, rate limits and outages", () => {
    expect(errorOf(readEruFilterAnswer(answer(403)))).toBeInstanceOf(
      EruSourceRefusedError,
    );
    expect(errorOf(readEruFilterAnswer(answer(404)))).toBeInstanceOf(
      EruSourceRefusedError,
    );
    const limited = errorOf(
      readEruFilterAnswer(answer(429, { "Retry-After": "30" })),
    );
    expect(limited).toBeInstanceOf(EruRateLimitedError);
    expect(limited).toMatchObject({ retryAfterMs: 30_000 });
    expect(errorOf(readEruFilterAnswer(answer(503)))).toMatchObject({
      name: "EruUnavailableError",
      retryable: true,
      httpStatus: 503,
    });
  });
});

describe("readEruList", () => {
  test("reads every listed licence of a holder IČO", async () => {
    const reads = readEruList(
      byIco,
      html(await fixture("list-by-ico.html")),
    ).unwrap();
    expect(reads.withheldMatches).toBe(0);
    expect(reads.rows.map(({ licenceNumber }) => licenceNumber)).toEqual([
      "119900011",
      "119900029",
      "129900037",
    ]);
  });

  test("a holder IČO search counts masked rows instead of reading them", async () => {
    const list = (await fixture("list-by-ico.html")).replace(
      "119900029</a></td><td>Lhotická energetika a.s.</td><td>Lhotice</td><td>Lhotice-město</td><td>Podlesný</td>",
      "119900029</a></td><td>----------------</td><td>----------------</td><td>----------------</td><td>----------------</td>",
    );
    const reads = readEruList(byIco, html(list)).unwrap();
    expect(reads.rows.map(({ licenceNumber }) => licenceNumber)).toEqual([
      "119900011",
      "129900037",
    ]);
    expect(reads.withheldMatches).toBe(1);
  });

  test("a holder name search counts masked rows and returns nothing of them", async () => {
    const list = (await fixture("list-by-ico.html"))
      .replace(
        'name="SubjRegNum" value="99000008*"',
        'name="SubjRegNum" value=""',
      )
      .replace('name="SubjName" value=""', 'name="SubjName" value="Lhotick*"')
      .replace(
        "119900029</a></td><td>Lhotická energetika a.s.</td><td>Lhotice</td><td>Lhotice-město</td><td>Podlesný</td>",
        "119900029</a></td><td>----------------</td><td>----------------</td><td>----------------</td><td>----------------</td>",
      );
    const reads = readEruList(
      plan({ query: { type: "holder-name", name: "Lhotick" } }),
      html(list),
    ).unwrap();
    expect(reads.rows.map(({ licenceNumber }) => licenceNumber)).toEqual([
      "119900011",
      "129900037",
    ]);
    expect(reads.withheldMatches).toBe(1);
  });

  test("a facility search counts masked rows and returns nothing of them", async () => {
    const reads = readEruList(
      plan({
        facility: { city: "Lhotice", licenceType: "power_generation" },
      }),
      html(await fixture("list-by-facility.html")),
    ).unwrap();
    expect(reads.rows.map(({ licenceNumber }) => licenceNumber)).toEqual([
      "119900061",
    ]);
    expect(reads.withheldMatches).toBe(1);
  });

  test("more matches than the list's first page is too broad", async () => {
    const error = errorOf(
      readEruList(
        plan({ query: { type: "holder-name", name: "Teplo" } }),
        html(await fixture("list-paged.html")),
      ),
    );
    expect(error).toBeInstanceOf(EruTooBroadError);
    expect(error).toMatchObject({ matched: 43, licences: [], limit: 5 });
  });

  test("more matches than one call reads is too broad and names the matches", async () => {
    const paged = await fixture("list-paged.html");
    const firstRows = paged
      .split("\n")
      .filter(
        (line) => line.includes("indexOddRow") || line.includes("indexEvenRow"),
      )
      .slice(0, ERU_MAX_DETAIL_READS + 2);
    // The first row's holder is masked: it is counted, never listed.
    const [maskedRow = "", ...publishedRows] = firstRows;
    const maskedNumber = />(\d{9})<\/a>/u.exec(maskedRow)?.[1] ?? "";
    firstRows.splice(
      0,
      firstRows.length,
      maskedRow.replace(
        /(<\/a><\/td>)<td>[^<]*<\/td>/u,
        "$1<td>----------------</td>",
      ),
      ...publishedRows,
    );
    const start = paged.indexOf('<tr  class="indexOddRow">');
    const end = paged.indexOf('<tr><td colspan="100">');
    const list =
      `${paged.slice(0, start)}${firstRows.join("\n")}\n${paged.slice(end)}`.replace(
        /Zobrazeno 1 až 30 z celkem 43 záznamů/u,
        "Zobrazeno 1 až 7 z celkem 7 záznamů",
      );
    const error = errorOf(
      readEruList(
        plan({ query: { type: "holder-name", name: "Teplo" } }),
        html(list),
      ),
    );
    expect(error).toBeInstanceOf(EruTooBroadError);
    expect(error).toMatchObject({ matched: 7 });
    const listed = error instanceof EruTooBroadError ? error.licences : [];
    expect(listed).toHaveLength(ERU_MAX_DETAIL_READS + 1);
    expect(maskedNumber).toMatch(/^\d{9}$/u);
    expect(listed.map(({ licenceNumber }) => licenceNumber)).not.toContain(
      maskedNumber,
    );
  });

  test("a licence number keeps only its own row", async () => {
    const list = (await fixture("list-by-ico.html"))
      .replace(
        'name="SubjRegNum" value="99000008*"',
        'name="SubjRegNum" value=""',
      )
      .replace('name="LicId" value=""', 'name="LicId" value="119900029*"');
    const reads = readEruList(
      planEruLicenceLookup("119 900 029").unwrap(),
      html(list),
    ).unwrap();
    expect(reads.rows.map(({ licenceNumber }) => licenceNumber)).toEqual([
      "119900029",
    ]);
  });

  test("an empty list reads no detail", async () => {
    const list = (await fixture("list-empty.html"))
      .replace(
        'name="SubjName" value="Nikdo takový*"',
        'name="SubjName" value=""',
      )
      .replace('name="LicId" value=""', 'name="LicId" value="119900999*"');
    expect(
      readEruList(
        planEruLicenceLookup("119900999").unwrap(),
        html(list),
      ).unwrap(),
    ).toEqual({ rows: [], withheldMatches: 0 });
  });

  test("refuses a list that does not echo the filter sent", async () => {
    expect(
      errorOf(
        readEruList(
          plan({ query: { type: "holder-name", name: "Lhotická" } }),
          html(await fixture("list-by-ico.html")),
        ),
      ),
    ).toMatchObject({ name: "EruUnavailableError", retryable: false });
  });

  test("a cadastre search needs the page to show the same cadastre mode", async () => {
    const byCadastreName = plan({ facility: { cadastre: "Podlesí" } });
    const list = (await fixture("list-by-facility.html"))
      .replace('name="TezCity" value="Lhotice*"', 'name="TezCity" value=""')
      .replace(
        'name="TezCadaster" value=""',
        'name="TezCadaster" value="Podlesí*"',
      );
    const byName = list
      .replace('value="CadasterId" checked="checked"/>', 'value="CadasterId"/>')
      .replace(
        'value="CadasterName"/>',
        'value="CadasterName" checked="checked"/>',
      );
    expect(readEruList(byCadastreName, html(byName)).isOk()).toBe(true);
    expect(errorOf(readEruList(byCadastreName, html(list)))).toMatchObject({
      name: "EruUnavailableError",
      retryable: false,
    });
  });

  test("a page in another charset, with invalid UTF-8 or not a page fails", async () => {
    const page = await fixture("list-by-ico.html");
    for (const response of [
      {
        ...html(page),
        headers: new Headers({
          "Content-Type": "text/html; charset=ISO-8859-2",
        }),
      },
      html(new Uint8Array([0x3c, 0x70, 0x3e, 0xc3, 0x28])),
      {
        ...html("{}"),
        headers: new Headers({ "Content-Type": "application/json" }),
      },
    ]) {
      expect(errorOf(readEruList(byIco, response))).toMatchObject({
        name: "EruUnavailableError",
        retryable: false,
      });
    }
  });
});

describe("readEruDetail", () => {
  test("joins the list status and keeps the narrowed facilities", async () => {
    const [, row] = await rowsOf(byIco, await fixture("list-by-ico.html"));
    const licence = row
      ? readEruDetail(
          byIco,
          row,
          html(await fixture("detail-production.html")),
        ).unwrap()
      : null;
    expect(licence).toMatchObject({
      licenceNumber: "119900029",
      status: "Udělená licence",
      holder: { status: "published", ico: "99000008" },
      source_url:
        "https://licence.eru.gov.cz/detail.php?lic-id=119900029&sequence=1,2",
    });
    expect(licence?.facilities).toHaveLength(2);
    expect(JSON.stringify(licence)).not.toContain("Zástupce");
  });

  test("a masked list row is never read, even if its detail names a holder", async () => {
    const facilities = plan({
      facility: { city: "Lhotice", licenceType: "power_generation" },
    });
    const list = await fixture("list-by-facility.html");
    const masked = parseListPage(list)
      .unwrap()
      .rows.find(({ holderName }) => holderName === null);
    const printed = (await fixture("detail-withheld.html")).replace(
      "<h1>----------------</h1>",
      "<h1>Printed Name</h1>",
    );
    const error = masked
      ? errorOf(readEruDetail(facilities, masked, html(printed)))
      : null;
    expect(error).toBeInstanceOf(EruUnavailableError);
    expect(JSON.stringify(error)).not.toContain("Printed Name");
  });

  test.each([
    ["another IČO", "IČO: 99000016"],
    ["no IČO", ""],
  ])(
    "a published holder with %s fails a holder IČO search",
    async (_case, printed) => {
      const rows = await rowsOf(byIco, await fixture("list-by-ico.html"));
      const row = rows.find(
        ({ licenceNumber }) => licenceNumber === "129900037",
      );
      const other = (await fixture("detail-distribution.html")).replace(
        "IČO: 99000008",
        () => printed,
      );
      expect(
        row ? errorOf(readEruDetail(byIco, row, html(other))) : null,
      ).toMatchObject({ name: "EruUnavailableError", retryable: false });
    },
  );

  test("a detail without the listed holder or with other facilities fails", async () => {
    const rows = await rowsOf(byIco, await fixture("list-by-ico.html"));
    const row = rows.find(({ licenceNumber }) => licenceNumber === "119900029");
    const masked = (await fixture("detail-production.html")).replace(
      "<h1>Lhotická energetika a.s.</h1>",
      "<h1>----------------</h1>",
    );
    expect(
      row ? errorOf(readEruDetail(byIco, row, html(masked))) : null,
    ).toMatchObject({ name: "EruUnavailableError", retryable: false });
    const otherFacilities = row && { ...row, facilityNumbers: ["1", "3"] };
    expect(
      otherFacilities
        ? errorOf(
            readEruDetail(
              byIco,
              otherFacilities,
              html(await fixture("detail-production.html")),
            ),
          )
        : null,
    ).toMatchObject({ name: "EruUnavailableError", retryable: false });
  });

  test("a detail page in unexpected markup is not to be retried", async () => {
    const [row] = await rowsOf(byIco, await fixture("list-by-ico.html"));
    expect(
      row
        ? errorOf(
            readEruDetail(byIco, row, html("<html><body>Údržba</body></html>")),
          )
        : null,
    ).toMatchObject({ name: "EruUnavailableError", retryable: false });
  });
});

describe("planEruSearch", () => {
  test.each([
    [{}, "Give a licence number"],
    [{ query: { type: "holder-name", name: "Teplo*" } }, "must not contain"],
    [{ facility: { city: "   " } }, "facility.city must not be empty"],
    [
      { facility: { minElectricMw: 5, maxElectricMw: 1 } },
      "min_electric_mw must not exceed max_electric_mw",
    ],
    [{ facility: { minThermalMw: -1 } }, "non-negative"],
    [{ facility: { minElectricMw: 1e-7 } }, "plain decimal"],
    [{ facility: { maxThermalMw: 1e21 } }, "plain decimal"],
  ] as const)("refuses %p", (search, message) => {
    const error = errorOf(planEruSearch(search));
    expect(error).toBeInstanceOf(EruValidationError);
    expect(error.message).toContain(message);
  });

  test("a licence lookup refuses a number of an unknown licence type", () => {
    expect(errorOf(planEruLicenceLookup("999900029"))).toBeInstanceOf(
      EruValidationError,
    );
    expect(errorOf(planEruLicenceLookup("99000008"))).toBeInstanceOf(
      EruValidationError,
    );
  });
});

describe("classifyEruQuery", () => {
  test.each([
    ["119900029", { type: "licence-number", licenceNumber: "119900029" }],
    ["119 900 029", { type: "licence-number", licenceNumber: "119900029" }],
    ["99000008", { type: "holder-ico", ico: "99000008" }],
    ["990 00 008", { type: "holder-ico", ico: "99000008" }],
    ["Teplo Podlesí", { type: "holder-name", name: "Teplo Podlesí" }],
  ] as const)("%p", (input, expected) => {
    expect(classifyEruQuery(input).unwrap()).toEqual(expected);
  });

  test("rejects a bad IČO checksum and an unknown licence type", () => {
    expect(errorOf(classifyEruQuery("99000009"))).toBeInstanceOf(
      EruValidationError,
    );
    expect(errorOf(classifyEruQuery("999999999"))).toBeInstanceOf(
      EruValidationError,
    );
  });
});
