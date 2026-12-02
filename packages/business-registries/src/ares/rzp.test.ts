import { describe, expect, test } from "bun:test";

import recordedRzp from "./__fixtures__/rzp-45274649.redacted.json";
import { isRzpResponse, parseRzpResponse } from "./rzp.js";

// ARES RŽP GET for IČO 45274649. The excerpt keeps public company data
// and substitutes synthetic names for responsible representatives.
const DATE = "2026-12-02";

describe("RŽP response", () => {
  test("normalizes licence history and preserves activity and establishment details", () => {
    expect(parseRzpResponse(recordedRzp, DATE)).toMatchObject({
      status: "complete",
      asOf: DATE,
      licences: [
        {
          subject:
            "Výroba, obchod a služby neuvedené v přílohách 1 až 3 živnostenského zákona",
          kindCode: "L",
          status: "active",
          startsOn: "1992-09-30",
          endsOn: null,
          activities: [
            {
              activity:
                "Vydavatelské činnosti, polygrafická výroba, knihařské a kopírovací práce",
            },
            {
              activity:
                "Provozování vodovodů a kanalizací a úprava a rozvod vody",
            },
          ],
          establishments: [
            {
              establishmentId: "1002706912",
              establishmentAddress: "č.ev. 9, 43201 Kadaň",
              name: "ČEZ a.s., Elektrárna Tušimice",
              validFrom: "2011-01-31",
            },
          ],
        },
        {
          subject: "Obráběčství",
          kindCode: "R",
          status: "interrupted",
          interruptions: [{ validFrom: "2014-03-05", validTo: "2034-12-31" }],
        },
        { subject: "Masérské služby", status: "ended", endsOn: "1999-09-08" },
      ],
    });
  });

  test("applies licence dates and overlapping restrictions in precedence order", () => {
    const start = "2024-01-01";
    const parsed = parseRzpResponse(
      {
        icoId: recordedRzp.icoId,
        zaznamy: [
          {
            primarniZaznam: true,
            zivnosti: [
              {
                predmetPodnikani: "starts tomorrow",
                datumVzniku: "2026-12-03",
              },
              { predmetPodnikani: "no start date" },
              {
                predmetPodnikani: "expires today",
                datumVzniku: start,
                platnostDo: DATE,
              },
              {
                predmetPodnikani: "expired yesterday",
                datumVzniku: start,
                platnostDo: "2026-12-01",
              },
              {
                predmetPodnikani: "interrupted since today",
                datumVzniku: start,
                preruseniZivnosti: [{ platnostOd: DATE }],
              },
              {
                predmetPodnikani: "suspension lasts through today",
                datumVzniku: start,
                preruseniZivnosti: [{ platnostOd: DATE }],
                pozastaveniZivnosti: [{ platnostOd: start, platnostDo: DATE }],
              },
              {
                predmetPodnikani: "ended while suspended",
                datumVzniku: start,
                datumZaniku: DATE,
                pozastaveniZivnosti: [{ platnostOd: start }],
              },
              {
                predmetPodnikani: "suspension expired",
                datumVzniku: start,
                preruseniZivnosti: [{ platnostOd: "2026-12-03" }, {}],
                pozastaveniZivnosti: [
                  { platnostOd: start, platnostDo: "2026-12-01" },
                ],
              },
            ],
          },
        ],
      },
      DATE,
    );
    expect(
      parsed.status === "complete" &&
        parsed.licences.map(({ subject, status }) => [subject, status]),
    ).toEqual([
      ["starts tomorrow", "pending"],
      ["no start date", "unknown"],
      ["expires today", "active"],
      ["expired yesterday", "ended"],
      ["interrupted since today", "interrupted"],
      ["suspension lasts through today", "suspended"],
      ["ended while suspended", "ended"],
      ["suspension expired", "active"],
    ]);
  });

  test("allowlists only the representative's name and appointment dates", () => {
    const raw = {
      icoId: recordedRzp.icoId,
      zaznamy: [
        {
          primarniZaznam: true,
          zivnosti: [
            {
              odpovedniZastupci: [
                {
                  jmeno: "Radka",
                  prijmeni: "Křišťálová",
                  platnostOd: "2002-01-14",
                  datumNarozeni: "1976-01-19",
                  titulPredJmenem: "Ing.",
                  statniObcanstvi: "CZ",
                },
              ],
            },
          ],
        },
      ],
    };
    expect(isRzpResponse(raw)).toBe(true);
    const parsed = parseRzpResponse(raw, DATE);
    expect(
      parsed.status === "complete" &&
        parsed.licences.at(0)?.responsibleRepresentatives,
    ).toEqual([
      { name: "Radka Křišťálová", validFrom: "2002-01-14", validTo: null },
    ]);
  });

  test("distinguishes a registered subject without licences from a missing registration", () => {
    expect(
      parseRzpResponse({ icoId: recordedRzp.icoId, zaznamy: [] }, DATE),
    ).toEqual({ status: "not_found" });
    expect(
      parseRzpResponse(
        {
          icoId: recordedRzp.icoId,
          zaznamy: [{ primarniZaznam: true }],
        },
        DATE,
      ),
    ).toEqual({ status: "complete", asOf: DATE, licences: [] });
  });

  test("checks nested dates and the array shape at the upstream boundary", () => {
    expect(isRzpResponse(recordedRzp)).toBe(true);
    expect(
      isRzpResponse({
        icoId: recordedRzp.icoId,
        zaznamy: [
          {
            primarniZaznam: true,
            zivnosti: [{ preruseniZivnosti: [{ platnostDo: 2034 }] }],
          },
        ],
      }),
    ).toBe(false);
  });
});
