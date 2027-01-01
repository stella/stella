import { describe, expect, test } from "bun:test";

import { CLAUSE_PIECES, WHOLE_WORDS } from "./court-words.js";
import {
  collapseLetterSpacing,
  collapsePrintedSpacing,
  collapseSpacedLetters,
  letterSpacingJoins,
} from "./letter-spacing.js";

// Real letter-spaced court headings collapse; short single-letter word
// lists (Czech/Slovak prepositions) must stay untouched.
const GOLDEN: readonly (readonly [string, string])[] = [
  ["r o z h o d o l :", "rozhodol:"],
  ["z a m i e t a", "zamieta"],
  ["o d ô v o d n e n i e :", "odôvodnenie:"],
  ["súd r o z h o d o l : takto", "súd rozhodol: takto"],
  // Threshold floor: fewer than four spaced letters is left verbatim.
  ["a b", "a b"],
  ["a b c", "a b c"],
  ["u a v", "u a v"],
  // Four is the first run that collapses.
  ["a b c d", "abcd"],
  // Normal prose is never touched.
  ["hello world", "hello world"],
  ["vypořádal i  s námitkou", "vypořádal i s námitkou"],
  ["TRANSMARK spol. s  r. o.", "TRANSMARK spol. s r. o."],
  ["republiky a  o zmene", "republiky a o zmene"],
  ["majetku a  v prípade", "majetku a v prípade"],
  ["V. Z. a  A. Fakticky", "V. Z. a A. Fakticky"],
  ["A  M.-i Városi", "A M.-i Városi"],
  ["Í  T  É  L  E  T  E  T", "ÍTÉLETET"],
  ["I  N  D  O  K  O  L  Á  S", "INDOKOLÁS"],
  ["Ž  a  l  o  b  a    s  e    z  a  m  í  t  á", "Žaloba se zamítá"],
];

describe("collapseSpacedLetters", () => {
  test.each(["wyroku", "návrhu", "zrušila", "uložili", "rechts"])(
    "keeps the final letter of %s at a wide right boundary",
    (word) => {
      const printed = Array.from(word).join(" ");
      expect(collapseSpacedLetters(printed)).toBe(word);
      expect(collapseSpacedLetters(`Text  ${printed}  text`)).toBe(
        `Text ${word} text`,
      );
      expect(collapseSpacedLetters(`Text  ${printed} text`)).toBe(
        `Text ${word} text`,
      );
    },
  );

  test("leaves a cascade of increasing tracking widths intact", () => {
    // Each joined group exposes a new minimum width. The final letters,
    // no words of their own, keep a whitespace squeeze from hiding it.
    const groups = Array.from({ length: 32 }, (_, index) => {
      const gap = " ".repeat(index + 2);
      return gap + ["a", "b", "c", "d"].join(gap);
    });
    const printed = `${groups.join("").trim()} Text a b  s r text`;
    expect(collapseSpacedLetters(printed)).toBe(printed);
  });

  test.each(GOLDEN)("collapse(%p) === %p", (input, expected) => {
    expect(collapseSpacedLetters(input)).toBe(expected);
  });

  test("collapses only runs of four or more spaced letters", () => {
    // Exhaustive check of the threshold: build an n-letter spaced run and
    // confirm it collapses iff n >= 4.
    const letters = "abcdefgh";
    for (let n = 1; n <= letters.length; n++) {
      const run = letters.slice(0, n).split("").join(" ");
      const collapsed = collapseSpacedLetters(run);
      if (n >= 4) {
        expect(collapsed).toBe(letters.slice(0, n));
      } else {
        expect(collapsed).toBe(run);
      }
    }
  });

  test("is idempotent", () => {
    for (const [input] of GOLDEN) {
      const once = collapseSpacedLetters(input);
      expect(collapseSpacedLetters(once)).toBe(once);
    }
  });
});

describe("letterSpacingJoins", () => {
  test("names the gaps the fold removes, and only those", () => {
    const text = "súd r o z h o d o l : a b c dnes";
    const joins = letterSpacingJoins(text);
    // The spaced word's gaps, its spaced colon's included; the gaps of
    // "a b c" and every word gap stay.
    expect(joins).toEqual([5, 7, 9, 11, 13, 15, 17, 19]);
    const drawn = text
      .split("")
      .filter((_, index) => !joins.includes(index))
      .join("");
    expect(drawn).toBe(collapseSpacedLetters(text));
  });

  test("names nothing in text without spaced letters", () => {
    expect(letterSpacingJoins("hello   world")).toEqual([]);
  });
});

test.each([
  "Zobacz lit. a, c i e w związku.",
  "Por. lit. b i d w zw. z ustępem.",
  "Por. lit. a i f w zw. z ustępem.",
  "Por. lit. a i f i art. 8.",
  "Wynik z X i Y umowy.",
  "Opis Danych X i Y i pozostawiania kopii.",
  "Plan przez X i Y w zakresie prac.",
  "Plan przez X i Y z Podmiotem.",
  "Zmiany w X i w Y, przy odbiorze.",
  "Test w X i Y programu.",
  "Wzór RPN = R x Z x W.",
  "Podział zysków z E i D do wypłaty.",
  "Działa z polecenia R M i w ramach umowy.",
  "Wskazano osoby A B C D.",
  "A B C D",
  "A a B s",
  "č í m s p á ch a l",
  "e lj á r á s t m e gs z ü n t e t i.",
  "H A T Á R O ZA T",
  "Z a t o s a o d s u d z u j e :",
  "j e p o v i n n ý",
  "s a z a s t a v u j e.",
  "s ú v i n n í,",
  "b o l o p r í p u s t n é.",
  "p o d m i e n e č n e o d k l a d á.",
  "R M i w",
  "z E i D",
  "X i Y z",
  "w X i w Y,",
  "R x Z x W.",
  "b i d w",
  "a i f i",
  "P l a n C o s t s",
  "Návrh se z a m í t á a dále platí.",
  "z a n e p l a t n é",
  "D E C I S Ã O A parte",
  "s e",
  "n i e",
  "j e",
  "s ú",
])("keeps ambiguous spacing in %p", (printed) => {
  expect(collapseSpacedLetters(printed)).toBe(printed);
  expect(letterSpacingJoins(printed)).toEqual([]);
});

test.each([
  "sprawa",
  "práva",
  "veci",
  "zasada",
  "DESPACHO",
  "DECISÃO",
  "Entscheidungsgründe",
])("reads the entire heading %p", (word) => {
  expect(collapseSpacedLetters(Array.from(word).join(" "))).toBe(word);
});

test.each(["se", "nie", "je", "sú"])(
  "reads %p beside spaced emphasis",
  (word) => {
    expect(
      collapseSpacedLetters(`Text ${Array.from(word).join(" ")}   v r a c í .`),
    ).toBe(`Text ${word} vrací.`);
  },
);

test.each([
  "proto",
  "wyrok",
  "Recht",
  "rozhodl",
  "oprávnený",
  "ítéli",
  "rozhodol",
  "odôvodnenie",
  "zastavuje",
  "nepriznáva",
  "povinný",
  "zamieta",
  "nemá",
  "teda",
  "priznáva",
])("reads the complete operative word %p between ordinary words", (word) => {
  expect(
    collapseSpacedLetters(`Text ${Array.from(word).join(" ")} ďalej.`),
  ).toBe(`Text ${word} ďalej.`);
});

test("the ruling vocabulary does not override a lost word gap", () => {
  expect(collapseSpacedLetters("Uvádza, ž e m o ž n o podať návrh.")).toBe(
    "Uvádza, ž e m o ž n o podať návrh.",
  );
  expect(collapseSpacedLetters("Uvádza, ž e je to tak.")).toBe(
    "Uvádza, ž e je to tak.",
  );
  expect(collapseSpacedLetters("Návrh m o ž n o podať.")).toBe(
    "Návrh možno podať.",
  );
});

test("an opening quote leaves no detached initial on a recognized ruling word", () => {
  expect(collapseSpacedLetters("„P o z a s t a v u j e  účinnosť")).toBe(
    "„P o z a s t a v u j e účinnosť",
  );
});

test("the court vocabulary excludes every sampled multiword run", () => {
  const fused = new Map([
    ["azaväzuje", 1],
    ["boloprípustné", 1],
    ["jepovinná", 5],
    ["jepovinný", 11],
    ["jevinná", 1],
    ["jevinný", 7],
    ["kzmene", 1],
    ["nechvaľujesa", 1],
    ["nemánárok", 1],
    ["nemáprávo", 6],
    ["neprípustnúa", 1],
    ["nieje", 4],
    ["niejeprípustné", 1],
    ["odkladáa", 2],
    ["oprávnenýapovinný", 1],
    ["podmienečneodkladá", 1],
    ["podmienečnezastavuje", 1],
    ["sauznávajúzavinných", 1],
    ["sauznávazavinného", 3],
    ["sauznávazavinnú", 1],
    ["savracia", 1],
    ["sazamieta", 2],
    ["sazastavuje", 3],
    ["sazrušuje", 1],
    ["súvinní", 1],
    ["týmspá", 2],
    ["týmspáchal", 3],
    ["týmspáchala", 2],
    ["ustanovujee", 1],
    ["uznávasazavinného", 4],
    ["zastavu", 1],
    ["zatomusúdukladá", 4],
    ["zatosaodsudzuje", 8],
    ["zrušujev", 1],
    ["úhrnnýasúhrnný", 1],
    ["čímspáchal", 7],
    ["čímspáchali", 2],
  ]);
  expect([...fused.values()].reduce((sum, count) => sum + count, 0)).toBe(95);
  for (const piece of CLAUSE_PIECES) {
    expect([...fused.keys()].some((run) => run.includes(piece))).toBe(true);
  }
  for (const word of WHOLE_WORDS) {
    expect(fused.has(word)).toBe(false);
  }
});

test("whole words preserve only existing joins, never a printed boundary", () => {
  for (const word of WHOLE_WORDS) {
    const letters = Array.from(word);
    const printed = letters.join(" ");
    const line = `Text ${printed} text`;
    expect(collapseLetterSpacing(line, { reading: "published" })).toBe(
      `Text ${word} text`,
    );
    expect(collapseSpacedLetters(line)).toBe(`Text ${word} text`);
    for (let split = 1; split < letters.length; split++) {
      const separated = `${letters.slice(0, split).join(" ")}   ${letters.slice(split).join(" ")}`;
      expect(collapsePrintedSpacing(`Text ${separated} text`)).not.toContain(
        word,
      );
    }
  }
  expect(collapseSpacedLetters("Text P O U Č E N I E: text")).toBe(
    "Text POUČENIE: text",
  );
  expect(collapseSpacedLetters("Text B U D E text")).toBe("Text BUDE text");
});

// Ordinary words that end like a court word beside a link or a preposition,
// short words and capitals: all of them words the published reading joins.
test.each([
  "wyrokuje",
  "zawyrokuje",
  "kötelezik",
  "fűződő",
  "fûzõdõ",
  "fizetésképtelenséggel",
  "elektroenergetycznych",
  "zprostředkovatelských",
])("joins the whole word %s in every surrounding and case", (word) => {
  const capital = word.slice(0, 1).toUpperCase() + word.slice(1);
  for (const printed of [word, capital, word.toUpperCase()]) {
    const letters = Array.from(printed).join(" ");
    for (const [before, after] of [
      ["", ""],
      ["Text ", " text"],
      ["Text  ", "  text"],
      ["Text  ", " text"],
      ["Text ", "  text"],
      ["Text ", ", text"],
    ] as const) {
      const line = `${before}${letters}${after}`;
      expect(collapseSpacedLetters(line)).toBe(
        collapseSpacedLetters(line, "published"),
      );
      expect(collapseSpacedLetters(line)).toContain(printed);
    }
  }
});

test.each([
  ["Nejvyšší s o u d rozhodl", "Nejvyšší soud rozhodl"],
  ["od d n i a dzisiejszego", "od dnia dzisiejszego"],
  ["před n i m i stál", "před nimi stál"],
  ["č i l i", "čili"],
  ["Text b i e g terminu", "Text bieg terminu"],
  ["Text s m l o u v y čl a\np o d m í n k y", "Text smlouvy čl a\npodmínky"],
  ["Text s o u d  v čl s m l o u v y text", "Text soud v čl smlouvy text"],
  ["Text s m l o u v y čl a  b text", "Text smlouvy čl a b text"],
  ["Text s m l o u v y čl A b text", "Text smlouvy čl A b text"],
  ["Zastoupen J U D r. Janem", "Zastoupen JUDr. Janem"],
  ["J U D r. Jan", "JUDr. Jan"],
  ["firma Alfa G m b H zaplatí", "firma Alfa GmbH zaplatí"],
  ["Text b i e g i text", "Text biegi text"],
  ["Text p o v i n n o s t, i když", "Text povinnost, i když"],
  ["Text ž a l o b, a to", "Text žalob, a to"],
  ["Text s m l o u v y čl  B text", "Text smlouvy čl B text"],
  ["Text s m l o u v y čl a v Praze", "Text smlouvy čl a v Praze"],
  ["Soud ne p o v o l u j e se", "Soud ne povoluje se"],
  ["Soud ne  p l a t n é řízení", "Soud ne platné řízení"],
  ["Text s m l o u v y čl a text", "Text smlouvy čl a text"],
  ["Text u z n á v a j e text", "Text uznávaje text"],
  ["u z n á v a j e", "uznávaje"],
  ["Č T V R T roku", "ČTVRT roku"],
  ["Text  Z T V R D L text", "Text ZTVRDL text"],
  ["Text Z T V R D L text", "Text ZTVRDL text"],
  ["Obžalovaní ho b i l i pěstmi.", "Obžalovaní ho bili pěstmi."],
  ["Osoba bez l i g i text", "Osoba bez ligi text"],
  ["Ako v i n n í k zaplatí", "Ako vinník zaplatí"],
  ["Právě Č t v r t rozhodla", "Právě Čtvrt rozhodla"],
  [
    "Nejvyšší soud ČR Z A M Í T L dovolání.",
    "Nejvyšší soud ČR ZAMÍTL dovolání.",
  ],
  ["ŽALOBA SE Z A M Í T N E.", "ŽALOBA SE ZAMÍTNE."],
  ["S O U D rozhodl takto.", "SOUD rozhodl takto."],
  ["ŽALOBA SE Ř Í Z E N Í", "ŽALOBA SE ŘÍZENÍ"],
  ["Ř Í Z E N Í SE ZASTAVUJE", "ŘÍZENÍ SE ZASTAVUJE"],
  ["Nejvyšší  S O U D rozhodl", "Nejvyšší SOUD rozhodl"],
  ["Soud Z A M Í T L žalobu", "Soud ZAMÍTL žalobu"],
  ["Soud U S N E S E N Í M rozhodl", "Soud USNESENÍM rozhodl"],
])("joins the short word or the capitals in %s", (printed, expected) => {
  expect(collapseSpacedLetters(printed)).toBe(expected);
});

test.each([
  "strany A B C D text",
  "Osoby A A A N podpisují",
  "a X i Y w text",
  "body a i b i text",
  "proměnné x y z q text",
  "Toto je a b c d text.",
  "Text a b d e text",
  "Text i j k l text",
  "Text m n o p text",
  "Text p r á v a j e text",
  "K P S T Ř žalobce",
  "Text a i b c text",
  "A B C E žalobce",
  "Text A B C D E G text",
  "Text j e t o text",
  "Text t o j e text",
  "Text j e s a text",
  "lit. b i d w zw.",
  "lit. c i e w zw.",
  "zkratka P D P K T text",
  "Text j e p o v i n n ý text",
  "Text n i e j e text",
])("leaves initials, points and fused words as printed in %s", (printed) => {
  expect(collapseSpacedLetters(printed)).toBe(printed);
});

test.each(["„r u š í m“", "Text b u  d e text", "Text r u\u00a0š í text"])(
  "does not infer a partial word from %p",
  (printed) => {
    expect(letterSpacingJoins(printed)).toEqual([]);
    expect(collapseSpacedLetters(printed)).toBe(printed);
  },
);

test.each([
  ["Soud z r u š i l rozsudek.", "Soud zrušil rozsudek."],
  ["Súd u l o ž i l trest.", "Súd uložil trest."],
  ["Sąd o d r z u c a apelację.", "Sąd odrzuca apelację."],
  [
    "A bíróság e l u t a s í t j a keresetet.",
    "A bíróság elutasítja keresetet.",
  ],
  ["Súd z a m i e t o l žalobu.", "Súd zamietol žalobu."],
  ["Sąd u c h y l a wyrok.", "Sąd uchyla wyrok."],
  ["A bíróság k ö t e l e z i az alperest.", "A bíróság kötelezi az alperest."],
])("retains attested emphasis in %s", (printed, expected) => {
  expect(collapseSpacedLetters(printed)).toBe(expected);
});

test.each([
  // The article is part of the same run. Keeping only a prefix would split it.
  "A bíróság e l u t a s í t j a a keresetet.",
  "Súd j e p o v i n n ý zaplatiť.",
])("leaves unattested emphasis as printed in %s", (printed) => {
  expect(collapseSpacedLetters(printed)).toBe(printed);
});

test.each([
  "odsuzuje",
  "vyzýva",
  "odsudzujú",
  "prijíma",
  "opravuje",
  "zbavuje",
  "Otvára",
  "sudca",
  "Čadca",
  "Styk",
  "UZNESENIE",
  "môže",
  "zato",
])("reads %s and the short word spaced before it", (word) => {
  const text = `Súd  s a dnes ${Array.from(word).join(" ")} ďalej`;
  expect(collapseSpacedLetters(text)).toBe(`Súd sa dnes ${word} ďalej`);
});

test.each([
  "čímspáchal",
  "týmspáchala",
  "čímspáchali",
  "jevinná",
  "súvinní",
  "zatomusúdukladá",
  "sauznávajúzavinných",
  "môžesúd",
  "odkladáa",
  "oprávnenýapovinný",
])("recognizes the missing gaps in %s", (word) => {
  const text = `Text ${Array.from(word).join(" ")} text`;
  expect(collapseSpacedLetters(text)).toBe(text);
});

// Each word holds a court word and a prefix or an ending.
test.each([
  "uniewinnia",
  "protože",
  "nařízení",
  "powinna",
  "wskazuje",
  "žalovanému",
  "usnesením",
  "wyroku",
  "návrhu",
  "výroku",
  "rozhodla",
  "zrušila",
  "zavinené",
])("reads %s whole in every surrounding", (word) => {
  const printed = Array.from(word).join(" ");
  expect(collapseSpacedLetters(`Text ${printed} text`)).toBe(
    `Text ${word} text`,
  );
  expect(collapseSpacedLetters(`Text  ${printed}  text`)).toBe(
    `Text ${word} text`,
  );
  expect(collapseSpacedLetters(printed)).toBe(word);
  expect(collapseSpacedLetters(`Text ${printed} ho v texte`)).toBe(
    `Text ${word} ho v texte`,
  );
});

test.each([
  ["Súd o p r a v u j e ho v texte.", "Súd opravuje ho v texte."],
  ["Súd z b a v u j e ju v celom rozsahu.", "Súd zbavuje ju v celom rozsahu."],
  ["Soud v y z ý v á ji k doplnění.", "Soud vyzývá ji k doplnění."],
  ["Súd a ho z b a v u j e výkonu.", "Súd a ho zbavuje výkonu."],
])("a short word beside the run leaves it whole in %s", (printed, expected) => {
  expect(collapseSpacedLetters(printed)).toBe(expected);
});

test.each([
  "zastavujea",
  "zaneplatné",
  "zavinného",
  "ženáhrada",
  "muukladá",
  "návrhje",
  "žalobanávrh",
])("a piece no ordinary word has proves the lost gap in %s", (word) => {
  const text = `Text ${Array.from(word).join(" ")} text`;
  expect(collapseSpacedLetters(text)).toBe(text);
});

test.each(["Od ů v o d n ě n í", "o d ů v o d n ě ní"])(
  "keeps the letters of %s, a court word printed in two pieces",
  (text) => {
    expect(collapseSpacedLetters(text)).toBe(text);
  },
);

test("joins a word beside a short word that is no part of it", () => {
  expect(collapseSpacedLetters("Od p r á v a")).toBe("Od práva");
});

test.each([
  [
    "Žalobca  m á  voči žalovanému  n á r o k  na plnú",
    "Žalobca má voči žalovanému nárok na plnú",
  ],
  [
    "Žalobca  m á voči žalovanému  n á r o k  na plnú",
    "Žalobca má voči žalovanému nárok na plnú",
  ],
  ["j e    v i n n á   ,   ž e", "je vinná , že"],
  [
    "Text  t r h  tejto veci  r o z h o d o l  dnes",
    "Text trh tejto veci rozhodol dnes",
  ],
  // The long word has a wide gap on one side only.
  ["N Ã O  P R O V I M E N T O . u m", "NÃO PROVIMENTO. um"],
  ["na Z A M Í T Á   t í m,", "na ZAMÍTÁ tím,"],
  ["žalovanému O D M Í T Á  C o", "žalovanému ODMÍTÁ Co"],
])(
  "a short word spaced in a text that spaces a longer one joins: %s",
  (printed, read) => {
    expect(collapseSpacedLetters(printed)).toBe(read);
    expect(collapsePrintedSpacing(printed)).toBe(read);
  },
);

test.each([
  [
    "Sąd o d d a l a żądania z punktów a i b",
    "Sąd oddala żądania z punktów a i b",
  ],
  ["Z A M Í T Á  b i c výroku", "ZAMÍTÁ b i c výroku"],
  ["B E S C H L U S S  d i e Klage", "BESCHLUSS die Klage"],
])("two points keep apart from their conjunction in %s", (printed, read) => {
  expect(collapseSpacedLetters(printed)).toBe(read);
});

test.each([
  ["B E S C H L U S S\nD A ß der Kläger", "BESCHLUSS\nDAß der Kläger"],
  ["D E C I S Ã O  S r ª Maria", "DECISÃO Srª Maria"],
])(
  "a letter of both cases or of none stays in its word in %s",
  (printed, read) => {
    expect(collapseSpacedLetters(printed)).toBe(read);
  },
);

test.each([
  ["N E J V Y Š Š Í  S O U D  Č R v Brně", "NEJVYŠŠÍ SOUD Č R v Brně"],
  ["soud Z A M Í T Á  A i B návrh", "soud ZAMÍTÁ A i B návrh"],
  ["rozhodnutí v I  S E N Á T U text", "rozhodnutí v I SENÁTU text"],
  ["S E N T E N Ç A\nA e B requerem", "SENTENÇA\nA e B requerem"],
])("capitals no one word has keep the letters apart in %s", (printed, read) => {
  expect(collapseSpacedLetters(printed)).toBe(read);
});

test.each([
  "Strany  a b  spolu uzavreli v Nitre  z m l u v u  dnes",
  "Podľa  č l  spolu uzavreli v Nitre  z m l u v u  dnes",
  "Osoby  A B  spolu uzavreli v Nitre  z m l u v u  dnes",
  "Uvádza  a v  tejto platnej a účinnej  z m l u v e  dnes",
])("letters that spell no short word stay apart: %s", (printed) => {
  const [, letters = ""] = printed.split("  ");
  expect(collapseSpacedLetters(printed)).toContain(` ${letters} `);
});
