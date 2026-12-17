import { describe, expect, test } from "bun:test";

import { provisionMentionsDeadline } from "./deadline-suggestion";

describe("second review for provisions with a time limit", () => {
  test.each([
    "Odvolání se podává do patnácti dnů od doručení rozhodnutí.",
    "Námitky lze podat do 5 pracovních dnů.",
    "Stížnost lze podat do tří měsíců od doručení.",
    "Návrh musí soudu dojít nejpozději 31. prosince.",
    "O prodloužení lhůty rozhoduje soud.",
    "Odvolanie sa podáva do 15 dní od doručenia rozhodnutia.",
    "Rozhodne v lehote desiatich pracovných dní.",
    "Návrh podá bez zbytočného odkladu.",
    "Notice must be given within ten business days.",
  ])("%s", (text) => {
    expect(provisionMentionsDeadline(text)).toBe(true);
  });

  test.each([
    "Opožděné odvolání soud odmítne.",
    "Tento zákon nabývá účinnosti dne 1. ledna 2028.",
    "Funkčné obdobie je päť rokov.",
    "Ustanovení § 204 odst. 1 platí obdobně.",
    "The term of office is four years.",
  ])("no express time limit in %s", (text) => {
    expect(provisionMentionsDeadline(text)).toBe(false);
  });
});
