import { describe, expect, test } from "bun:test";
import { ok } from "node:assert/strict";

import { ZipArchive } from "@stll/docx-core/zip";

import {
  parseSkTaxSnapshot,
  SK_TAX_EXPORTS,
  skTaxArrearsKey,
  type SkTaxExport,
  skTaxVatKey,
} from "./sk-tax-snapshot";

const COMPANY_ICO = "00374954";

const zipXml = async (
  source: SkTaxExport,
  xml: string,
): Promise<Uint8Array> => {
  const zip = new ZipArchive();
  zip.set(SK_TAX_EXPORTS[source].path, xml);
  return await zip.generate();
};

const recordedXml = async (fixture: "ds_dphs" | "ds_iz_ran") =>
  await Bun.file(
    new URL(
      `__fixtures__/sk-tax-${fixture}-hronska-banka.xml`,
      import.meta.url,
    ),
  ).text();

const parseXml = async (source: SkTaxExport, xml: string) =>
  await parseSkTaxSnapshot(
    source,
    await zipXml(source, xml),
    new AbortController().signal,
  );

describe("Slovak tax exports", () => {
  test("projects the published VAT registration and operative payer date", async () => {
    const result = await parseXml("vat", await recordedXml("ds_dphs"));
    const vatKey = skTaxVatKey("SK2021847366");
    ok(vatKey !== null);

    expect(result.unwrap()).toEqual({
      asOf: "2026-12-02",
      vatRegistrationKeys: new Map([[COMPANY_ICO, vatKey]]),
      rows: new Map([
        [
          COMPANY_ICO,
          {
            type: "vat",
            registrationType: "§4b",
            registeredOn: "2004-07-01",
            payerSince: "2004-07-01",
          },
        ],
      ]),
    });
  });

  test("projects the published reliability grade without the tax identifier", async () => {
    const result = await parseXml(
      "reliability",
      await recordedXml("ds_iz_ran"),
    );

    expect(result.unwrap()).toEqual({
      asOf: "2026-12-01",
      vatRegistrationKeys: new Map(),
      rows: new Map([
        [COMPANY_ICO, { type: "reliability", grade: "vysoko spoľahlivý" }],
      ]),
    });
  });

  test("matches arrears on complete normalized name and seat", async () => {
    const result = await parseXml(
      "arrears",
      `<ZoznamDanovychDlznikov>
        <DatumAktualizacieZoznamu>31102026</DatumAktualizacieZoznamu>
        <DS_DSDD>
          <ITEM>
            <NAZOV_SUBJEKTU>Javorová energetika, a.s.</NAZOV_SUBJEKTU>
            <CIASTKA>275.43</CIASTKA>
            <ULICA_CISLO>Topoľová 15</ULICA_CISLO>
            <PSC>94901</PSC>
            <OBEC>Nitra</OBEC>
          </ITEM>
        </DS_DSDD>
      </ZoznamDanovychDlznikov>`,
    );
    const name = "JAVOROVÁ ENERGETIKA, A.S.";
    const key = skTaxArrearsKey({
      name,
      street: "Topoľová  15",
      postalCode: "949 01",
    });

    expect(result.unwrap().asOf).toBe("2026-10-31");
    ok(key !== null);
    expect([...result.unwrap().rows]).toEqual([
      [key, { type: "arrears", amountEur: "275.43" }],
    ]);
    const otherSeat = skTaxArrearsKey({
      name,
      street: "Topoľová 16",
      postalCode: "94901",
    });
    ok(otherSeat !== null);
    expect([...result.unwrap().rows.keys()]).not.toContain(otherSeat);
    expect(
      skTaxArrearsKey({ name, street: null, postalCode: "94901" }),
    ).toBeNull();
  });

  test("preserves cancellation grounds separately from VAT registration", async () => {
    const result = await parseXml(
      "vatCancellation",
      `<ZoznamPlatitelovDPHsDovodomNaZrusenieRegistracie>
        <DatumAktualizacieZoznamu>02122026</DatumAktualizacieZoznamu>
        <DS_DPHZ>
          <ITEM>
            <ROK_PORUSENIA>2025</ROK_PORUSENIA>
            <DAT_ZVEREJNENIA>02.12.2026</DAT_ZVEREJNENIA>
            <IC_DPH>SK0000000000</IC_DPH>
          </ITEM>
        </DS_DPHZ>
      </ZoznamPlatitelovDPHsDovodomNaZrusenieRegistracie>`,
    );
    expect(result.unwrap().rows.get(skTaxVatKey("SK0000000000") ?? "")).toEqual(
      {
        type: "vat-cancellation",
        groundsYear: "2025",
        publishedOn: "2026-12-02",
      },
    );
  });

  test("rejects a cancellation list with an unidentified entry", async () => {
    const result = await parseXml(
      "vatCancellation",
      `<ZoznamPlatitelovDPHsDovodomNaZrusenieRegistracie>
        <DatumAktualizacieZoznamu>02122026</DatumAktualizacieZoznamu>
        <DS_DPHZ><ITEM><ICO></ICO><IC_DPH>SK123</IC_DPH></ITEM></DS_DPHZ>
      </ZoznamPlatitelovDPHsDovodomNaZrusenieRegistracie>`,
    );
    expect(result.isErr()).toBe(true);
  });

  test("marks duplicate or malformed matched rows unavailable", async () => {
    const xml = await recordedXml("ds_dphs");
    const row = /<ITEM>[\s\S]*?<\/ITEM>/u.exec(xml)?.[0] ?? "";
    expect(row).toContain(COMPANY_ICO);
    const duplicate = await parseXml(
      "vat",
      xml.replace("</DS_DPHS>", () => `${row}</DS_DPHS>`),
    );
    const malformed = await parseXml(
      "vat",
      xml.replace("01.07.2004", "31.02.2004"),
    );

    expect(duplicate.unwrap().rows.get(COMPANY_ICO)).toBeNull();
    expect(malformed.unwrap().rows.get(COMPANY_ICO)).toBeNull();
  });

  test("rejects malformed or unexpected XML instead of reporting an empty list", async () => {
    const xml = await recordedXml("ds_dphs");
    const variants = [
      xml.replace("02122026", "31022026"),
      xml.replaceAll("DS_DPHS", "OtherRows"),
      xml
        .replaceAll("ICO", "OtherIdentifier")
        .replaceAll("IC_DPH", "OtherTaxIdentifier"),
      xml.replace("</DS_DPHS>", ""),
      xml.replace("?>", "?>\n<!DOCTYPE rows>"),
    ];
    for (const variant of variants) {
      expect(variant).not.toBe(xml);
      const result = await parseXml("vat", variant);
      ok(result.isErr());
      expect(result.error).toBe("invalid-snapshot");
    }
  });

  test("rejects snapshots already aborted before inflation", async () => {
    const bytes = await zipXml("vat", await recordedXml("ds_dphs"));

    const result = await parseSkTaxSnapshot("vat", bytes, AbortSignal.abort());
    ok(result.isErr());
    expect(result.error).toBe("aborted");
  });
});
