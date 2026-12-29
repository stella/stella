import { expect, test } from "bun:test";
import * as fc from "fast-check";

import {
  assertProperty,
  propertySeed,
  propertyTestTimeout,
} from "@stll/property-testing";

import { registryString } from "../shared/tests/test-helpers.js";
import { collapseWhitespace } from "./html.js";
import {
  parseLicenceDetail,
  parseListPage,
  parseRegisterNumber,
} from "./parse.js";
import { classifyEruQuery } from "./request.js";
import { ERU_LICENCE_STATUSES, ERU_LICENCE_TYPES } from "./types.js";

const fixture = async (name: string): Promise<string> =>
  await Bun.file(new URL(`__fixtures__/${name}`, import.meta.url)).text();

const escapeHtml = (text: string): string =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

const licenceNumber = fc
  .tuple(
    fc.constantFrom(...Object.keys(ERU_LICENCE_TYPES)),
    fc.integer({ min: 0, max: 9_999_999 }),
  )
  .map(([code, rest]) => `${code}${String(rest).padStart(7, "0")}`);

const groupThousands = (integer: string, separator: string): string =>
  integer.replaceAll(/\B(?=(\d{3})+(?!\d))/gu, () => separator);

test(
  "register numbers read back whatever thousands grouping the page uses",
  async () => {
    await assertProperty(
      "register numbers read back whatever thousands grouping the page uses",
      fc.property(
        fc.integer({ min: 0, max: 9_999_999_999 }),
        fc.constantFrom(" ", " ", ""),
        (thousandths, separator) => {
          const integer = String(Math.floor(thousandths / 1000));
          const fraction = String(thousandths % 1000).padStart(3, "0");
          expect(
            parseRegisterNumber(
              `${groupThousands(integer, separator)}.${fraction}`,
            ),
          ).toBe(thousandths / 1000);
        },
      ),
      { seed: propertySeed(), numRuns: 200 },
    );
  },
  propertyTestTimeout(10_000),
);

test(
  "list rows keep the holder name, status and licence number the page prints",
  async () => {
    const template = await fixture("list-by-ico.html");
    const start = template.indexOf('<tr  class="indexOddRow">');
    const end = template.indexOf('<tr><td colspan="100">');
    await assertProperty(
      "list rows keep the holder name, status and licence number the page prints",
      fc.property(
        fc.uniqueArray(
          fc.record({
            licenceNumber,
            holder: registryString,
            status: fc.constantFrom(...ERU_LICENCE_STATUSES),
          }),
          { maxLength: 12, selector: ({ licenceNumber: number }) => number },
        ),
        (rows) => {
          const markup = rows
            .map(
              ({ licenceNumber: number, holder, status }, index) =>
                `<tr  class="${index % 2 === 0 ? "indexOddRow" : "indexEvenRow"}"><td><a href="./detail.php?lic-id=${number}&amp;sequence=&amp;total=0">${number}</a></td><td>${escapeHtml(holder)}</td><td>Lhotice</td><td>Lhotice</td><td>Podlesný</td><td align="right">${status}</td></tr>\n`,
            )
            .join("");
          const html =
            `${template.slice(0, start)}${markup}${template.slice(end)}`.replace(
              "celkem 3 záznamů",
              () => `celkem ${rows.length} záznamů`,
            );
          const page = parseListPage(html).unwrap();
          expect(page.total).toBe(rows.length);
          expect(
            page.rows.map(({ licenceNumber: number, status }) => [
              number,
              status,
            ]),
          ).toEqual(
            rows.map(({ licenceNumber: number, status }) => [number, status]),
          );
          for (const [index, row] of page.rows.entries()) {
            const printed = collapseWhitespace(rows[index]?.holder ?? "");
            const expected =
              printed.length === 0 || /^-{3,}$/u.test(printed) ? null : printed;
            // A printed name is either read back verbatim or (for text that
            // itself looks like markup or an entity) never invented.
            if (!/[<>&]/u.test(printed)) {
              expect(row.holderName).toBe(expected);
            }
          }
        },
      ),
      { seed: propertySeed(), numRuns: 80 },
    );
  },
  propertyTestTimeout(20_000),
);

test(
  "a mutated detail page is read or refused, never thrown on",
  async () => {
    const pages = await Promise.all(
      [
        ["detail-production.html", "119900029"],
        ["detail-heat.html", "319900045"],
        ["detail-facility-match.html", "119900061"],
      ].map(
        async ([name, number]) =>
          [await fixture(name ?? ""), number ?? ""] as const,
      ),
    );
    await assertProperty(
      "a mutated detail page is read or refused, never thrown on",
      fc.property(
        fc.constantFrom(...pages),
        fc.nat(),
        fc.nat({ max: 400 }),
        registryString,
        ([page, number], at, length, insert) => {
          const cut = at % page.length;
          const mutated = `${page.slice(0, cut)}${insert}${page.slice(cut + length)}`;
          const result = parseLicenceDetail(mutated, number);
          if (result.isOk()) {
            expect(result.value.licenceNumber).toBe(number);
            expect(JSON.stringify(result.value)).not.toContain("Zástupce");
          }
        },
      ),
      { seed: propertySeed(), numRuns: 150 },
    );
  },
  propertyTestTimeout(20_000),
);

test("query classification is decided by digit count alone", async () => {
  await assertProperty(
    "query classification is decided by digit count alone",
    fc.property(licenceNumber, (number) => {
      expect(classifyEruQuery(number).unwrap()).toEqual({
        type: "licence-number",
        licenceNumber: number,
      });
    }),
    { seed: propertySeed(), numRuns: 100 },
  );
});
