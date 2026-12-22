import { describe, expect, test } from "bun:test";

import { normalizeEli } from "@stll/agent-input";

import { MCP_AGENT_INPUT_READERS } from "./agent-input-readers";
import { usSectionIdentity } from "./us-code-citations";

const { readCitation } = MCP_AGENT_INPUT_READERS.eli;

describe("citations read as one work identifier", () => {
  test.each([
    ["89/2012 Sb.", "https://www.e-sbirka.cz/eli/cz/sb/2012/89"],
    ["2013. évi V. törvény", "urn:hu:magyar-kozlony:2013-evi-v-torveny"],
    [
      "123/2020. Korm. rendelet (123/2020. (IV. 30.) Korm. rendelet)",
      "urn:hu:magyar-kozlony:123-2020-iv-30-korm-rendelet",
    ],
    [
      "ustawa z dnia 23 kwietnia 1964 r. - Kodeks cywilny (Dz. U. z 1964 r. Nr 16, poz. 93)",
      "https://eli.gov.pl/eli/DU/1964/93",
    ],
    ["M.P. z 2026 r. poz. 925", "https://eli.gov.pl/eli/MP/2026/925"],
    ["section 1983 of title 42, United States Code", "/us/usc/t42/s1983"],
    ["42 U.S.C. § 1983", "/us/usc/t42/s1983"],
    ["42 U.S.C. § 1983(a)", "/us/usc/t42/s1983"],
    [
      "12 C.F.R. § 1026.18",
      "https://www.ecfr.gov/current/title-12/section-1026.18",
    ],
  ])("%s names %s", (text, work) => {
    expect(readCitation(text)).toBe(work);
  });

  test.each([
    "89/2012 Sb. és 2013. évi V. törvény",
    "2013. évi V. törvény és 2012. évi I. törvény",
    "123/2020. Korm. rendelet",
    "a polgári törvénykönyv",
    "Dz. U. z 2024 r. poz. 1061 i 1237",
    "Dz.U. z 2024 r. poz. 1061 i 1237.",
    "Dz.U. 2023 poz. 1610, 2024 poz. 5",
    "Dz.U. 2023 poz. 1610 oraz z 2024 poz. 5",
    "Dz.U. 1964 poz. 93 oraz art. 5 k.p.c.",
    "Dz.U. 1964 poz. 93 oraz art. 3 pzp",
    "Przepisy wprowadzające Kodeks cywilny (Dz. U. z 1964 r. Nr 16, poz. 93)",
    "ustawa z dnia 19 kwietnia 1969 r. - Kodeks karny (Dz. U. z 1997 r. Nr 88, poz. 553)",
    "art. 415 k.c.",
    "89/2012 Sb. i Dz. U. z 1964 r. Nr 16, poz. 93",
    "42 U.S.C. §§ 1981-1983",
    "42 U.S.C. § 1983 et seq.",
    "section 1983 of title 42, United States Code et seq.",
    "42 USC § 1983 and /us/usc/t28/s1331",
    "/us/usc/t28/s1331 and 42 USC § 1983",
    "42 U.S.C. § 1983 and 28 U.S.C. § 1331",
    "89/2012 Sb. and 42 U.S.C. § 1983",
    // The Code prints two sections under this number.
    "5 U.S.C. § 3598",
    "42 U.S.C.",
  ])("%s names no single work", (text) => {
    expect(readCitation(text)).toBeUndefined();
  });
});

describe("Polish readings leave other countries' citations as they are", () => {
  test.each([
    ["89/2012 Sb. a art. 5 KP", "https://www.e-sbirka.cz/eli/cz/sb/2012/89"],
    [
      "zákon č. 89/2012 Sb., cena 100 KC",
      "https://www.e-sbirka.cz/eli/cz/sb/2012/89",
    ],
    ["2013. évi V. törvény (KK)", "urn:hu:magyar-kozlony:2013-evi-v-torveny"],
  ])("%s names %s", (text, work) => {
    expect(readCitation(text)).toBe(work);
  });
});

describe("Polish addresses read as one work identifier", () => {
  test.each([
    "https://eli.gov.pl/eli/DU/1964/93",
    "https://eli.gov.pl/eli/MP/2005/1219",
    // A position may itself read as a year; the year still comes first.
    "https://eli.gov.pl/eli/DU/2024/1907",
  ])("%s is read as stored, in every spelling", (address) => {
    expect(normalizeEli(address, MCP_AGENT_INPUT_READERS.eli)).toEqual({
      ok: true,
      value: address,
    });
    for (const spelling of [
      `${address}/`,
      address.toLowerCase(),
      address.replace("https://eli.gov.pl", ""),
      address.replace("https://eli.gov.pl/eli/", ""),
    ]) {
      expect(normalizeEli(spelling, MCP_AGENT_INPUT_READERS.eli)).toMatchObject(
        { ok: true, value: address },
      );
    }
  });

  test("a path past the act asks for the act", () => {
    expect(
      normalizeEli(
        "https://eli.gov.pl/eli/DU/1964/93/ogl",
        MCP_AGENT_INPUT_READERS.eli,
      ).ok,
    ).toBe(false);
  });
});

describe("US addresses read as one work identifier", () => {
  test.each([
    "/us/usc/t42/s1983",
    "/us/usc/t42/s2000e-2",
    "/us/usc/t5/s3598/other",
    "/us/usc/t42/s300a–1...300a–5",
    "/us/usc/t18a/pl/96/456/s1",
    "https://www.ecfr.gov/current/title-12/section-1026.18",
    "https://www.ecfr.gov/current/title-26/section-1.401(a)(9)-2",
    "https://www.ecfr.gov/current/title-41/section-101-26.506",
    "https://www.ecfr.gov/current/title-22/section-1600.152-1600.159",
    "https://www.ecfr.gov/current/title-7/section-1777.16%20through%201777.29",
    "https://www.ecfr.gov/current/title-7/part-15b/appendix-Appendix%20A%20to%20Part%2015b",
  ])("%s is read as stored", (address) => {
    expect(normalizeEli(address, MCP_AGENT_INPUT_READERS.eli)).toEqual({
      ok: true,
      value: address,
    });
  });

  test.each([
    "https://www.ecfr.gov/current/title-31/appendix-Appendix%20A%20to%20Chapter%20V",
    "https://www.ecfr.gov/current/title-12/part-15b/appendix-Appendix%20A%20to%20Part%2015b",
  ])("%s cannot absorb another work", (address) => {
    for (const second of [
      "/us/usc/t28/s1331",
      "https://www.ecfr.gov/current/title-12/section-1026.18",
      "28 U.S.C. § 1331",
    ]) {
      const pair = address + encodeURIComponent(` and ${second}`);
      expect(normalizeEli(pair, MCP_AGENT_INPUT_READERS.eli).ok).toBe(false);
      expect(usSectionIdentity(pair).type).toBe("refused");
    }
  });

  test.each([
    "/us/usc/t42",
    "/us/usc/t42/s1983,1985",
    "/us/usc/t42/s1983;1985",
    "https://www.ecfr.gov/current/title-12/section-1026.18, 1026.19",
    "https://www.ecfr.gov/current/title-12/section-1026.18%2C%201026.19",
    "https://www.ecfr.gov/current/title-12/section-1026.18 and 1026.19",
    "/us/usc/t42/s1983/a/1",
    "/us/usc/t42/chapter21",
    "https://www.ecfr.gov/current/title-12/section-1026.18#p-1026.18(c)",
    "https://www.ecfr.gov/current/title-12/part-1026",
    "https://www.ecfr.gov/current/title-12/section-1026.18%",
    "https://example.org/current/title-12/section-1026.18",
  ])("%s names no stored work", (address) => {
    expect(normalizeEli(address, MCP_AGENT_INPUT_READERS.eli).ok).toBe(false);
  });
});
