import { expect, test } from "bun:test";

import { isAmount } from "./table-amount.logic";

test.each([
  "120 000",
  "1 240 000,00 Kč",
  "1\u00A0000",
  "14,25 %",
  "1,234.50",
  "1'000.–",
  "1 000,-",
  "− 5 000",
  "-€1,200",
  "$ 99",
  "CZK 1 000",
  "EUR −5 000",
  "EUR − 5 000",
  "US$ 5",
  "12 500 zł",
  "(1 200)",
  "١٬٢٣٤ ٪",
  " 900 ",
])("%p stays on one line", (text) => {
  expect(isAmount(text)).toBe(true);
});

test.each([
  "",
  "Kč",
  "Základ 1",
  "1 l = 1 dm3",
  "m2 • kg • s-2",
  "120 000 korun českých",
  "§ 2958 odst. 1",
  "10 000 a 20 000",
  "1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16",
])("%p may wrap", (text) => {
  expect(isAmount(text)).toBe(false);
});
