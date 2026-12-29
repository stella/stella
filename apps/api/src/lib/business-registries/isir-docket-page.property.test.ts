import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import type { CzInsolvencyFileNumber } from "@stll/business-registries/entity-checks";
import { assertProperty } from "@stll/property-testing";

import {
  isirDocketPageHtml,
  type IsirPageSections,
} from "./__fixtures__/isir-docket-page";
import { readIsirDocketPage } from "./isir-docket-page";

const FILE_NUMBER = {
  type: "file-number",
  courtCode: "KSPH",
  senate: 38,
  serial: 1234,
  year: 2024,
} as const satisfies CzInsolvencyFileNumber;
const PRINTED_FILE_NUMBER = "KSPH 38 INS 1234 / 2024";

const read = async (html: string) =>
  await readIsirDocketPage(new TextEncoder().encode(html), FILE_NUMBER);

const page = (sections: IsirPageSections) =>
  isirDocketPageHtml(PRINTED_FILE_NUMBER, sections);

const two = (value: number) => String(value).padStart(2, "0");

/**
 * A day and minute outside the hours the clock changes in, those of the two
 * earlier rows a filing may have too.
 */
const moment = fc.record({
  year: fc.integer({ min: 2008, max: 2030 }),
  month: fc.integer({ min: 1, max: 12 }),
  day: fc.integer({ min: 1, max: 28 }),
  hour: fc.integer({ min: 5, max: 23 }),
  minute: fc.integer({ min: 0, max: 59 }),
});
const documentId = fc.option(
  fc.integer({ min: 1, max: 99_999_999 }).map(String),
  { nil: undefined },
);
const filing = fc.record({
  moment,
  titles: fc.array(
    fc.constantFrom(
      "Usnesení o úpadku",
      "Zpráva insolvenčního správce",
      "Návrh – přílohy",
      "Žádost (č. 2)",
    ),
    { minLength: 1, maxLength: 4 },
  ),
  documentId,
  attachmentId: documentId,
  finalOn: fc.uniqueArray(fc.integer({ min: 1, max: 28 }), { maxLength: 3 }),
  appeal: fc.option(fc.constantFrom("VSPH", "VSOL", "NSCR"), {
    nil: undefined,
  }),
  /** Titles the register showed an hour apart before, newest first. */
  replacedTitles: fc.array(fc.constantFrom("Sdělení", "Žaloba"), {
    maxLength: 2,
  }),
  /** Whether the register shows those earlier rows only. */
  isWithdrawn: fc.boolean(),
});
type GeneratedFiling = Parameters<Parameters<typeof filing.map<unknown>>[0]>[0];

const printedRow = (value: GeneratedFiling, number: string) => ({
  number,
  date: `${two(value.moment.day)}.${two(value.moment.month)}.${String(value.moment.year)}`,
  time: `${two(value.moment.hour)}:${two(value.moment.minute)}`,
  titles: value.titles,
  documentId: value.documentId,
  attachmentId: value.attachmentId,
  finalOn: value.finalOn.map((day) => `${two(day)}.03.2025`),
  appeal:
    value.appeal === undefined ? undefined : `3 ${value.appeal} 22 / 2026`,
});

const earlierHour = (value: GeneratedFiling, index: number) =>
  `${two(value.moment.hour - index - 1)}:${two(value.moment.minute)}`;

const isWithdrawn = (value: GeneratedFiling) =>
  value.isWithdrawn && value.replacedTitles.length > 0;

/** A filing's rows as the page prints them: the replaced ones, then its own. */
const printed = (value: GeneratedFiling, number: string) => [
  ...value.replacedTitles
    .map((title, index) => ({
      number,
      date: printedRow(value, number).date,
      time: earlierHour(value, index),
      titles: [title],
      isReplaced: true,
    }))
    .toReversed(),
  ...(isWithdrawn(value) ? [] : [printedRow(value, number)]),
];

const documentUrl = (id: string | undefined) =>
  id === undefined
    ? null
    : `https://isir.justice.cz/isir/doc/dokument.PDF?id=${id}`;

const expected = (
  value: GeneratedFiling,
  number: string,
  disputeFileNumber: string | null,
) => {
  // The offset is the register's; the wall time is what the page printed.
  const day = `${String(value.moment.year)}-${two(value.moment.month)}-${two(value.moment.day)}`;
  const earlier = value.replacedTitles.map((title, index) => ({
    wallTime: `${day}T${earlierHour(value, index)}:00`,
    title,
  }));
  const [latest, ...older] = earlier;
  if (latest !== undefined && isWithdrawn(value)) {
    return {
      number,
      ...latest,
      earlierEntries: older,
      documentUrl: null,
      attachmentUrl: null,
      finalOn: [],
      disputeFileNumber,
      appealFileNumber: null,
    };
  }
  return {
    number,
    wallTime: `${day}T${two(value.moment.hour)}:${two(value.moment.minute)}:00`,
    title: value.titles.join("; "),
    earlierEntries: earlier,
    documentUrl: documentUrl(value.documentId),
    attachmentUrl: documentUrl(value.attachmentId),
    finalOn: value.finalOn.map((final) => `2025-03-${two(final)}`),
    disputeFileNumber,
    appealFileNumber:
      value.appeal === undefined ? null : `3 ${value.appeal} 22/2026`,
  };
};

const byNumber = <T extends { number: string }>(filings: readonly T[]) =>
  filings.toSorted((left, right) => (left.number < right.number ? -1 : 1));

describe("readIsirDocketPage", () => {
  test("reads back every filing and dispute a page lists", async () => {
    await assertProperty(
      "reads back every filing and dispute a page lists",
      fc.asyncProperty(
        fc.array(filing, { maxLength: 6 }),
        fc.array(filing, { maxLength: 6 }),
        fc.array(fc.array(filing, { minLength: 1, maxLength: 4 }), {
          maxLength: 4,
        }),
        async (before, after, disputes) => {
          fc.pre(before.length + after.length + disputes.length > 0);
          const disputeNumber = (index: number) =>
            `${String(index + 100)} ICM 7 / 2025`;
          const docket = await read(
            page({
              A: before.flatMap((value, index) =>
                printed(value, String(index + 1)),
              ),
              B: after.flatMap((value, index) =>
                printed(value, String(index + 1)),
              ),
              C: disputes.flatMap((rows, dispute) =>
                rows
                  .flatMap((value, index) =>
                    printed(
                      value,
                      `C${String(dispute + 1)} - ${String(index + 1)}`,
                    ),
                  )
                  .map((row, index) => ({
                    ...row,
                    dispute: index === 0 ? disputeNumber(dispute) : undefined,
                  })),
              ),
            }),
          );
          const { filings, disputes: listed } = docket.unwrap();
          expect(
            byNumber(filings).map(
              ({ publishedAt, earlierEntries, ...rest }) => ({
                ...rest,
                wallTime: publishedAt.slice(0, 19),
                earlierEntries: earlierEntries.map((entry) => ({
                  wallTime: entry.publishedAt.slice(0, 19),
                  title: entry.title,
                })),
              }),
            ),
          ).toEqual(
            byNumber([
              ...before.map((value, index) =>
                expected(value, `A-${String(index + 1)}`, null),
              ),
              ...after.map((value, index) =>
                expected(value, `B-${String(index + 1)}`, null),
              ),
              ...disputes.flatMap((rows, dispute) =>
                rows.map((value, index) =>
                  expected(
                    value,
                    `C${String(dispute + 1)}-${String(index + 1)}`,
                    `${String(dispute + 100)} ICm 7/2025`,
                  ),
                ),
              ),
            ]),
          );
          const instants = filings.map(({ publishedAt }) =>
            Date.parse(publishedAt),
          );
          expect(instants).toEqual(
            instants.toSorted((left, right) => right - left),
          );
          expect(
            listed
              .map(({ fileNumber, filings: count }) => ({ fileNumber, count }))
              .toSorted((left, right) =>
                left.fileNumber < right.fileNumber ? -1 : 1,
              ),
          ).toEqual(
            disputes.map((rows, dispute) => ({
              fileNumber: `${String(dispute + 100)} ICm 7/2025`,
              count: rows.length,
            })),
          );
          for (const dispute of listed) {
            const own = filings.filter(
              ({ disputeFileNumber }) =>
                disputeFileNumber === dispute.fileNumber,
            );
            expect(dispute.latestFilingAt).toBe(own.at(0)?.publishedAt ?? "");
            const shownAt = own
              .flatMap((entry) => [entry, ...entry.earlierEntries])
              .map(({ publishedAt }) => publishedAt)
              .toSorted((left, right) => Date.parse(left) - Date.parse(right));
            expect(Date.parse(dispute.openedAt)).toBe(
              Date.parse(shownAt.at(0) ?? ""),
            );
          }
        },
      ),
    );
  });
});

const first = {
  number: "1",
  date: "12.09.2025",
  time: "13:56",
  titles: ["Nový nápad"],
  documentId: "63000001",
} as const;
const disputeRow = {
  ...first,
  number: "C1 - 1",
  dispute: "221 ICM 7 / 2025",
} as const;
const WHOLE = page({ A: [first], C: [disputeRow] });

describe("a page that is not the known layout", () => {
  test("is read when nothing differs", async () => {
    expect((await read(WHOLE)).isOk()).toBe(true);
  });

  test.each([
    {
      name: "another proceeding",
      html: isirDocketPageHtml("KSPH 38 INS 1235 / 2024", { A: [first] }),
      part: "file-number",
    },
    {
      name: "an outage page",
      html: "<html><body><h1>Odstávka</h1></body></html>",
      part: "file-number",
    },
    {
      name: "a missing section",
      html: `${WHOLE.slice(0, WHOLE.indexOf('<div id="zalozkaD">'))}${WHOLE.slice(WHOLE.indexOf('<div id="zalozkaP">'))}`,
      part: "section",
    },
    {
      name: "an unlabelled section",
      html: WHOLE.replace("zalozka_a_nadpis_oddil_D", "nadpis"),
      part: "columns",
    },
    {
      name: "a renamed column",
      html: WHOLE.replace("Datum právní moci", "Právní moc"),
      part: "columns",
    },
    {
      name: "a section shown in part",
      html: WHOLE.replace("1-1 z 1", "1-1 z 151"),
      part: "count",
    },
    {
      name: "filings without a count",
      html: WHOLE.replace("Zobrazené záznamy", "Záznamy"),
      part: "count",
    },
    {
      name: "an impossible date",
      html: page({ A: [{ ...first, date: "31.02.2025" }] }),
      part: "row",
    },
    {
      name: "a document outside the register's document address",
      html: WHOLE.replace("/isir/doc/dokument.PDF?id=", "//example.test/?id="),
      part: "row",
    },
    {
      name: "two current filings with one number",
      html: page({ A: [first, first] }),
      part: "row",
    },
    {
      name: "a docket without filings",
      html: page({}),
      part: "count",
    },
    {
      name: "a dispute without a file number",
      html: page({ C: [{ ...disputeRow, dispute: undefined }] }),
      part: "dispute",
    },
    {
      name: "a dispute with two file numbers",
      html: page({
        C: [
          disputeRow,
          { ...disputeRow, number: "C1 - 2", dispute: "222 ICM 8 / 2025" },
        ],
      }),
      part: "dispute",
    },
  ])("is refused: $name", async ({ html, part }) => {
    const refusal = await read(html);
    expect(refusal.isErr() && refusal.error.reason).toBe(part);
  });

  test("an appeal in a register the page does not name is left out", async () => {
    const docket = await read(
      page({ A: [{ ...first, appeal: "3 null 713 / 2024" }] }),
    );
    expect(docket.unwrap().filings.at(0)?.appealFileNumber).toBeNull();
  });

  test("a row repeated unchanged adds nothing to its filing", async () => {
    const docket = await read(
      page({
        A: [{ ...first, documentId: undefined, isReplaced: true }, first],
      }),
    );
    expect(docket.unwrap().filings).toMatchObject([
      {
        number: "A-1",
        documentUrl:
          "https://isir.justice.cz/isir/doc/dokument.PDF?id=63000001",
        earlierEntries: [],
      },
    ]);
  });

  test("a withdrawn filing is listed without its document", async () => {
    const docket = await read(
      page({
        A: [
          { ...first, documentId: undefined, isReplaced: true },
          { ...first, number: "2" },
        ],
      }),
    );
    expect(byNumber(docket.unwrap().filings)).toMatchObject([
      { number: "A-1", title: "Nový nápad", documentUrl: null },
      { number: "A-2" },
    ]);
  });

  test("the details name each trustee with a role and the stated days", async () => {
    const trustees = [
      {
        role: "Insolvenční správce",
        name: "Mgr. Bohdana Křepelková LL.M., MBA",
      },
      { role: "Oddělený správce", name: "Křepelková a Jeřábek, v.o.s." },
    ];
    const stated = isirDocketPageHtml(
      PRINTED_FILE_NUMBER,
      { A: [first] },
      { trustees, claimsDeadline: "19.05.2025" },
    );
    expect((await read(stated)).unwrap().details).toEqual({
      trustees,
      claimsDeadline: "2025-05-19",
      proceedingEndedOn: null,
    });
    const ended = isirDocketPageHtml(
      PRINTED_FILE_NUMBER,
      { A: [first] },
      { endedOn: "30.01.2026" },
    );
    expect((await read(ended)).unwrap().details).toEqual({
      trustees: [],
      claimsDeadline: null,
      proceedingEndedOn: "2026-01-30",
    });
  });

  test.each([
    {
      name: "a renamed label",
      html: WHOLE.replace("Konec lhůty pro přihlášení", "Lhůta pro přihlášky"),
    },
    {
      name: "a day printed in words",
      html: isirDocketPageHtml(
        PRINTED_FILE_NUMBER,
        { A: [first] },
        { claimsDeadline: "19. května 2025" },
      ),
    },
  ])("details with $name are no details, beside the filings", async (row) => {
    const docket = (await read(row.html)).unwrap();
    expect(docket.details).toBeNull();
    expect(docket.filings.length).toBeGreaterThan(0);
  });

  test("a page without the trustees' section states none", async () => {
    const renamed = WHOLE.replace(
      "<strong>Insolvenční správce",
      "<strong>Správci",
    );
    expect(renamed).not.toBe(WHOLE);
    expect((await read(renamed)).unwrap().details?.trustees).toBeNull();
  });

  test("what is said about a trustee is no trustee", async () => {
    const trustees = [
      { role: "Insolvenční správce", name: "Bohdana Křepelková" },
    ];
    const stated = isirDocketPageHtml(
      PRINTED_FILE_NUMBER,
      { A: [first] },
      { trustees },
    ).replace("- kancelář:", "- sídlo:");
    expect((await read(stated)).unwrap().details?.trustees).toEqual(trustees);
  });

  test("creditors' claims never reach the docket", async () => {
    const docket = await read(
      page({ A: [first], P: [{ ...first, number: "P1 - 1" }] }),
    );
    expect(JSON.stringify(docket.unwrap())).not.toContain("Věřitel s.r.o.");
    expect(docket.unwrap().filings).toHaveLength(1);
  });
});

describe("the order and the sections of a page", () => {
  test("of rows published in one minute the later one comes first", async () => {
    const replaced = (title: string) => ({
      ...first,
      titles: [title],
      documentId: undefined,
      isReplaced: true,
    });
    const docket = await read(
      page({
        A: [
          replaced("Žaloba"),
          replaced("Sdělení"),
          { ...first, number: "2" },
          first,
        ],
      }),
    );
    expect(
      docket.unwrap().filings.map(({ number, earlierEntries }) => ({
        number,
        earlier: earlierEntries.map(({ title }) => title),
      })),
    ).toEqual([
      { number: "A-1", earlier: ["Sdělení", "Žaloba"] },
      { number: "A-2", earlier: [] },
    ]);
  });

  test("a page that lists a section twice is not read as whole", async () => {
    const html = page({ A: [first] });
    const section = html.slice(
      html.indexOf('<div id="zalozkaA">'),
      html.indexOf('<div id="zalozkaB">'),
    );
    expect((await read(html)).isOk()).toBe(true);
    const repeated = await read(
      html.replace("</body>", () => `${section}</body>`),
    );
    expect(repeated.isErr() && repeated.error.reason).toBe("section");
  });
});
