import { expect, test } from "bun:test";

import { caseLawSourceQualifiers } from "./case-law-source-label.logic";

const source = (adapterKey: string, name: string, publicHomeUrl: string) => ({
  adapterKey,
  name,
  publicHomeUrl,
});

test("a publisher feeding two sources is told apart by each one's address", () => {
  const qualifiers = caseLawSourceQualifiers([
    source("cz-ns", "Nejvyšší soud", "https://rozhodnuti.nsoud.cz"),
    source("cz-ns-sbirka", "Nejvyšší soud", "https://sbirka.nsoud.cz"),
    source("cz-us", "Ústavní soud", "https://www.usoud.cz/rozhodnuti"),
  ]);

  expect([...qualifiers]).toEqual([
    ["cz-ns", "rozhodnuti.nsoud.cz"],
    ["cz-ns-sbirka", "sbirka.nsoud.cz"],
    ["cz-us", null],
  ]);
});
