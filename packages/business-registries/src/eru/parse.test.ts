import { describe, expect, test } from "bun:test";

import {
  parseAddressParts,
  parseDataUpdatedAt,
  parseFilterEcho,
  parseLicenceDetail,
  parseListPage,
  parseRegisterDate,
  parseRegisterNumber,
} from "./parse.js";

// Fixtures are synthetic pages in the register's markup: every holder,
// identifier, address, facility, cadastre and licence number is invented.
const fixture = async (name: string): Promise<string> =>
  await Bun.file(new URL(`__fixtures__/${name}`, import.meta.url)).text();

describe("parseListPage", () => {
  test("reads each row, its status and the detail link narrowed to matches", async () => {
    const page = parseListPage(await fixture("list-by-facility.html"));
    expect(page.isOk()).toBe(true);
    expect(page.unwrap()).toEqual({
      total: 2,
      rows: [
        {
          licenceNumber: "119900053",
          holderName: null,
          city: null,
          district: null,
          region: null,
          status: "Udělená licence",
          detailUrl:
            "https://licence.eru.gov.cz/detail.php?lic-id=119900053&sequence=1&total=1",
          facilityNumbers: ["1"],
        },
        {
          licenceNumber: "119900061",
          holderName: "Pekárna Javorová s.r.o.",
          city: "Lhotice",
          district: "Lhotice-venkov",
          region: "Podlesný",
          status: "Udělená licence",
          detailUrl:
            "https://licence.eru.gov.cz/detail.php?lic-id=119900061&sequence=2,3&total=3",
          facilityNumbers: ["2", "3"],
        },
      ],
    });
  });

  test("keeps the page order of odd and even rows and reads an empty cell as absent", async () => {
    const page = parseListPage(await fixture("list-by-ico.html")).unwrap();
    expect(page.rows.map(({ licenceNumber }) => licenceNumber)).toEqual([
      "119900011",
      "119900029",
      "129900037",
    ]);
    expect(page.rows.map(({ status }) => status)).toEqual([
      "Zaniklá licence",
      "Udělená licence",
      "Zrušená licence",
    ]);
    expect(page.rows[2]?.district).toBeNull();
    expect(page.rows.map(({ facilityNumbers }) => facilityNumbers)).toEqual([
      [],
      ["1", "2"],
      [],
    ]);
  });

  test("reads an empty list only from its header row", async () => {
    const empty = await fixture("list-empty.html");
    expect(parseListPage(empty).unwrap()).toEqual({ total: 0, rows: [] });
    expect(
      parseListPage(empty.replace('class="indexHeader"', 'class="x"')).isErr(),
    ).toBe(true);
  });

  test("reads a list with rows only with its record count", async () => {
    const html = (await fixture("list-by-ico.html")).replace(
      "celkem 3 záznamů",
      "",
    );
    expect(parseListPage(html).isErr()).toBe(true);
  });

  test("refuses a row whose link names facilities it cannot read", async () => {
    const html = (await fixture("list-by-ico.html")).replace(
      "sequence=1,2&amp;",
      "sequence=1,x&amp;",
    );
    expect(parseListPage(html).isErr()).toBe(true);
  });

  test("reads the matched total beyond the first page", async () => {
    const page = parseListPage(await fixture("list-paged.html")).unwrap();
    expect(page.total).toBe(43);
    expect(page.rows).toHaveLength(30);
  });

  test("an applied filter without rows matched nothing", async () => {
    expect(parseListPage(await fixture("list-empty.html")).unwrap()).toEqual({
      total: 0,
      rows: [],
    });
  });

  test("refuses a row with a status the register does not list", async () => {
    const html = (await fixture("list-by-ico.html")).replace(
      ">Zrušená licence<",
      ">Pozastavená licence<",
    );
    expect(parseListPage(html).isErr()).toBe(true);
  });

  test("refuses detail links it cannot read as rows", async () => {
    const html = (await fixture("list-by-ico.html")).replaceAll(
      "indexOddRow",
      "resultRow",
    );
    expect(
      parseListPage(html.replaceAll("indexEvenRow", "resultRow")).isErr(),
    ).toBe(true);
  });

  test("refuses a link that leaves the register's detail page", async () => {
    const html = (await fixture("list-by-ico.html")).replace(
      "./detail.php?lic-id=119900011",
      "https://example.test/detail.php?lic-id=119900011",
    );
    expect(parseListPage(html).isErr()).toBe(true);
  });
});

describe("parseFilterEcho", () => {
  test("reads the text filters with their prefix mark and the selected options", async () => {
    const echo = parseFilterEcho(
      await fixture("list-by-facility.html"),
    ).unwrap();
    expect(echo.get("TezCity")).toBe("Lhotice*");
    expect(echo.get("GroupId")).toBe("11");
    expect(echo.get("SelAdProcStatusId")).toBe("__ANY__");
    expect(echo.get("SubjRegNum")).toBe("");
  });

  test("a page without the filter form is not a filtered list", () => {
    expect(
      parseFilterEcho(
        "<html><body><p>Poslední aktualizace</p></body></html>",
      ).isErr(),
    ).toBe(true);
  });
});

describe("parseLicenceDetail", () => {
  test("reads an electricity production licence with its facilities", async () => {
    const detail = parseLicenceDetail(
      await fixture("detail-production.html"),
      "119900029",
    ).unwrap();
    expect(detail).toMatchObject({
      licenceNumber: "119900029",
      type: { code: "11", name: "výroba elektřiny" },
      startedOn: "2003-09-15",
      authorisedOn: null,
      version: 4,
      holder: {
        status: "published",
        name: "Lhotická energetika a.s.",
        ico: "99000008",
        address: {
          street: "Lipová 12/4",
          postalCode: "15000",
          city: "Lhotice",
          district: "Lhotice-město",
          region: "Podlesný",
          country: "CZ",
        },
      },
      dataUpdatedAt: "2026-11-30T11:35:37+01:00",
    });
    expect(detail.totals).toEqual({
      heading: "Celkový instalovaný výkon [MW]",
      unit: "MW",
      rows: [
        {
          label: "Celkový",
          values: [
            { column: "Elektrický", value: 12.345 },
            { column: "Tepelný", value: 0 },
          ],
        },
        {
          label: "Vodní",
          values: [
            { column: "Elektrický", value: 12.345 },
            { column: "Tepelný", value: 0 },
          ],
        },
      ],
      attributes: [{ label: "Počet zdrojů", value: "4" }],
    });
    expect(detail.facilities.map(({ number, name }) => [number, name])).toEqual(
      [
        ["1", "Vodní elektrárna Lhotice-Jez"],
        ["2", "Vodní elektrárna Lhotice-Splav"],
      ],
    );
    expect(detail.facilities[0]?.address).toEqual({
      street: "U Jezu 7",
      postalCode: "99901",
      city: "Lhotice-Jez",
      district: "Lhotice-venkov",
      region: "Podlesný",
      country: null,
      textAddress:
        "99901 Lhotice-Jez, U Jezu 7, okres Lhotice-venkov, kraj Podlesný",
    });
  });

  test("never reads the responsible representative", async () => {
    const detail = parseLicenceDetail(
      await fixture("detail-production.html"),
      "119900029",
    ).unwrap();
    expect(JSON.stringify(detail)).not.toContain("Zástupce");
  });

  test("reads heat capacity rows, blank electric cells and cadastre rows", async () => {
    const detail = parseLicenceDetail(
      await fixture("detail-heat.html"),
      "319900045",
    ).unwrap();
    expect(detail.type).toEqual({ code: "31", name: "výroba tepelné energie" });
    expect(detail.totals?.heading).toBe("Celkový tepelný výkon provozoven MW");
    expect(
      detail.totals?.rows.map(({ label, values }) => [label, values]),
    ).toEqual([
      [
        "Celkový",
        [
          { column: "Elektrický", value: 9.5 },
          { column: "Tepelný", value: 40.25 },
        ],
      ],
      [
        "Parní",
        [
          { column: "Elektrický", value: null },
          { column: "Tepelný", value: 15.125 },
        ],
      ],
      [
        "Horkovodní",
        [
          { column: "Elektrický", value: null },
          { column: "Tepelný", value: 25.125 },
        ],
      ],
      [
        "Výkon KVET",
        [
          { column: "Elektrický", value: null },
          { column: "Tepelný", value: 15.125 },
        ],
      ],
    ]);
    expect(detail.facilities[1]?.cadastre).toEqual([
      {
        area: "Podlesí",
        code: "999911",
        municipality: "Podlesí",
        parcels: "St. 201/1",
      },
      {
        area: "Podlesí-Předměstí",
        code: "999929",
        municipality: "Podlesí",
        parcels: null,
      },
    ]);
  });

  test("reads grouped thousands and spanning facility attributes", async () => {
    const detail = parseLicenceDetail(
      await fixture("detail-facility-match.html"),
      "119900061",
    ).unwrap();
    expect(detail.totals?.rows[0]?.values).toEqual([
      { column: "Elektrický", value: 2345.678 },
      { column: "Tepelný", value: 7654.321 },
    ]);
    expect(detail.facilities.map(({ number }) => number)).toEqual(["2", "3"]);
    expect(detail.facilities[0]?.capacities?.attributes).toEqual([
      { label: "Počet zdrojů", value: "4" },
      { label: "Vodní tok", value: "Lhotečka" },
      { label: "Říční km", value: "1.25000" },
    ]);
  });

  test("an ended licence has no capacity or facility tables", async () => {
    const detail = parseLicenceDetail(
      await fixture("detail-ended.html"),
      "119900011",
    ).unwrap();
    expect(detail.totals).toBeNull();
    expect(detail.facilities).toEqual([]);
    expect(detail.holder).toMatchObject({
      status: "published",
      address: {
        district: null,
        textAddress: "Lipová 12/4, 150 00 Lhotice, kraj Podlesný, země CZ",
      },
    });
  });

  test("a masked holder is withheld, not an empty or dashed name", async () => {
    const detail = parseLicenceDetail(
      await fixture("detail-withheld.html"),
      "119900053",
    ).unwrap();
    expect(detail.holder).toEqual({ status: "withheld" });
  });

  test("refuses a holder row without a name, or no holder row", async () => {
    const page = await fixture("detail-production.html");
    expect(
      parseLicenceDetail(
        page.replace("<h1>Lhotická energetika a.s.</h1>", "<h1></h1>"),
        "119900029",
      ).isErr(),
    ).toBe(true);
    expect(
      parseLicenceDetail(
        page.replace("Držitel licence", "Jiný údaj"),
        "119900029",
      ).isErr(),
    ).toBe(true);
  });

  test("refuses a page for another licence", async () => {
    expect(
      parseLicenceDetail(
        await fixture("detail-production.html"),
        "119900011",
      ).isErr(),
    ).toBe(true);
  });

  test("refuses a page without the licence table", () => {
    expect(parseLicenceDetail("<html></html>", "119900011").isErr()).toBe(true);
  });

  test("refuses a malformed start date", async () => {
    const html = (await fixture("detail-production.html")).replace(
      "15.09.2003",
      "31.02.2003",
    );
    expect(parseLicenceDetail(html, "119900029").isErr()).toBe(true);
  });
});

describe("value readers", () => {
  test.each([
    ["12.345", 12.345],
    ["2 345.678", 2345.678],
    ["2 345.678", 2345.678],
    ["0,5", 0.5],
    ["9.50000", 9.5],
    ["", null],
    ["n/a", null],
  ])("parseRegisterNumber(%p)", (text, expected) => {
    expect(parseRegisterNumber(text)).toBe(expected);
  });

  test("parseRegisterDate reads dd.mm.yyyy and rejects impossible dates", () => {
    expect(parseRegisterDate("01.08.2001").unwrap()).toBe("2001-08-01");
    expect(parseRegisterDate("  ").unwrap()).toBeNull();
    expect(parseRegisterDate("2001-08-01").isErr()).toBe(true);
    expect(parseRegisterDate("30.02.2001").isErr()).toBe(true);
  });

  test("parseDataUpdatedAt places the refresh time in Prague", () => {
    expect(
      parseDataUpdatedAt(
        "<p>Poslední aktualizace dat proběhla 01.07.2026 08:05:09</p>",
      ),
    ).toBe("2026-07-01T08:05:09+02:00");
    expect(parseDataUpdatedAt("<p>nothing</p>")).toBeNull();
  });

  test("parseAddressParts drops masks and keeps every printed part", () => {
    expect(parseAddressParts(["----------------"])).toBeNull();
    expect(
      parseAddressParts(["Náves 1", "U Rybníka", "999 01 Podlesí"]),
    ).toEqual({
      street: "Náves 1, U Rybníka",
      postalCode: "99901",
      city: "Podlesí",
      district: null,
      region: null,
      country: null,
      textAddress: "Náves 1, U Rybníka, 999 01 Podlesí",
    });
  });
});
