import { describe, expect, test } from "bun:test";

import { UI_LOCALES } from "@stll/locales";
import type { UiLocale } from "@stll/locales";
import { normalizeUnicode } from "@stll/text-normalize";

import { runReplyChecks } from "@/checks";
import type { MailSnapshot } from "@/types";

const RECEIVED: MailSnapshot = {
  attachments: { items: [], status: "available" },
  bcc: [],
  bodyHtml: "",
  bodyText: "",
  cc: [],
  conversationId: null,
  draftKind: "reply",
  fieldsKey: "",
  fileSupport: { source: "rebuilt", status: "available" },
  from: null,
  internetMessageId: null,
  itemInstanceKey: "test-item",
  itemId: null,
  mode: "read",
  sentAt: null,
  subject: "",
  to: [],
  userEmail: null,
};

const checksOf = (draft: string) =>
  runReplyChecks({ draft, snapshot: RECEIVED });

const datesIn = (draft: string): string[] =>
  checksOf(draft).flatMap((check) =>
    check.type === "dates" ? check.dates : [],
  );

const namesAttachment = (draft: string): boolean =>
  checksOf(draft).some(({ type }) => type === "attachment");

type Sample = {
  /** Sentences that promise a file. */
  attached: readonly string[];
  /** A sentence each, and the dates in it as they stand there. */
  dated: readonly (readonly [string, readonly string[]])[];
  /** A reply with neither. */
  plain: string;
};

const SAMPLES: Record<UiLocale, Sample> = {
  en: {
    attached: ["Please find the mark-up attached.", "The draft is enclosed."],
    dated: [
      [
        "You will have it by Friday, 8 January 2027.",
        ["Friday, 8 January 2027"],
      ],
      ["The hearing is on March 3rd.", ["March 3rd"]],
    ],
    plain:
      "The allegations are denied. We won 8 out of 10 cases. The door was pried open and the manuscript is lost.",
  },
  cs: {
    attached: ["Návrh posílám v příloze.", "Prikladam podepsanou smlouvu."],
    dated: [
      ["Ozveme se do pátku 8. ledna 2027.", ["pátku 8. ledna 2027"]],
      ["Jednání je 8. 1. 2027 v Brně.", ["8. 1. 2027"]],
      ["Termín je 15. unora, nejpozději zítra ráno.", ["15. unora", "zítra"]],
    ],
    plain: "Děkujeme za zprávu, s návrhem souhlasíme a smlouvu podepíšeme.",
  },
  sk: {
    attached: ["Návrh posielam v prílohe.", "Prikladám podpísanú zmluvu."],
    dated: [
      ["Ozveme sa do piatka 8. januára 2027.", ["piatka 8. januára 2027"]],
      ["Pojednávanie je v utorok 3. marca.", ["utorok 3. marca"]],
    ],
    plain: "Ďakujeme za správu, s návrhom súhlasíme a zmluvu podpíšeme.",
  },
  pl: {
    attached: ["Projekt przesyłam w załączniku.", "Zalaczam podpisaną umowę."],
    dated: [
      ["Odpowiemy do piątku, 8 stycznia 2027.", ["piątku, 8 stycznia 2027"]],
      ["Rozprawa odbędzie się 15 października.", ["15 października"]],
    ],
    plain: "Dziękujemy za wiadomość, zgadzamy się na projekt umowy.",
  },
  de: {
    attached: [
      "Anbei der Entwurf.",
      "Den Vertrag finden Sie im Anhang.",
      "Der Vertrag liegt in der Anlage bei.",
    ],
    dated: [
      [
        "Wir melden uns bis Freitag, den 8. Januar 2027.",
        ["Freitag, den 8. Januar 2027"],
      ],
      ["Der Termin ist am 3. März.", ["3. März"]],
      ["Wir antworten morgen.", ["morgen"]],
    ],
    plain: "Guten Morgen, vielen Dank, wir stimmen dem Entwurf zu.",
  },
  fr: {
    attached: ["Vous trouverez le projet ci-joint.", "Voir la pièce jointe."],
    dated: [
      [
        "Nous répondrons avant le vendredi 8 janvier 2027.",
        ["vendredi 8 janvier 2027"],
      ],
      ["L’audience est fixée au 1er août.", ["1er août"]],
      ["Réponse demain.", ["demain"]],
    ],
    plain: "Bonjour, cet homme a signé mais nous acceptons le projet.",
  },
  es: {
    attached: ["Adjunto el borrador.", "Encontrará adjunta la copia firmada."],
    dated: [
      [
        "Contestaremos antes del viernes, 8 de enero de 2027.",
        ["viernes, 8 de enero de 2027"],
      ],
      ["La vista es el 3 de marzo.", ["3 de marzo"]],
      ["Le escribo mañana.", ["mañana"]],
    ],
    plain: "Hablamos por la mañana y aceptamos el borrador del contrato.",
  },
  it: {
    attached: ["In allegato la bozza.", "Allego la copia firmata."],
    dated: [
      [
        "Risponderemo entro venerdì 8 gennaio 2027.",
        ["venerdì 8 gennaio 2027"],
      ],
      ["L’udienza è il 1º agosto.", ["1º agosto"]],
    ],
    plain: "Grazie per il messaggio, accettiamo la bozza del contratto.",
  },
  "pt-BR": {
    attached: ["Segue em anexo a minuta.", "Anexei a cópia assinada."],
    dated: [
      [
        "Responderemos até sexta-feira, 8 de janeiro de 2027.",
        ["sexta-feira, 8 de janeiro de 2027"],
      ],
      ["A audiência é em 3 de março.", ["3 de março"]],
    ],
    plain: "Obrigado, aceitamos a segunda versão da minuta do contrato.",
  },
  hu: {
    attached: ["A tervezetet mellékelem.", "Csatoltan küldöm a szerződést."],
    dated: [
      ["A választ 2027. január 8-án küldjük.", ["2027. január 8-án"]],
      ["A tárgyalás március 3-ig tart.", ["március 3-ig"]],
      ["Pénteken jelentkezünk.", ["Pénteken"]],
      ["A határidő 2027. 01. 08.", ["2027. 01. 08"]],
    ],
    plain: "Köszönjük az üzenetet, ma elfogadjuk a szerződés tervezetét.",
  },
  et: {
    attached: [
      "Projekt on manuses.",
      "Saadan manusena allkirjastatud lepingu.",
    ],
    dated: [
      ["Vastame reedeks, 8. jaanuariks 2027.", ["reedeks, 8. jaanuariks 2027"]],
      ["Istung on 3. märtsil.", ["3. märtsil"]],
    ],
    plain: "Täname kirja eest, nõustume lepingu projektiga.",
  },
  lt: {
    attached: ["Projektą rasite priede.", "Pridedu pasirašytą sutartį."],
    dated: [
      [
        "Atsakysime iki 2027 m. sausio 8 d., penktadienio.",
        ["2027 m. sausio 8 d.", "penktadienio"],
      ],
      ["Posėdis vyks kovo 3 d. Vilniuje.", ["kovo 3 d."]],
    ],
    plain: "Dėkojame už laišką, su sutarties projektu sutinkame.",
  },
  lv: {
    attached: ["Projekts ir pielikumā.", "Pievienoju parakstīto līgumu."],
    dated: [
      [
        "Atbildēsim līdz piektdienai, 2027. gada 8. janvārim.",
        ["piektdienai, 2027. gada 8. janvārim"],
      ],
      ["Sēde notiks 3. martā.", ["3. martā"]],
    ],
    plain: "Paldies par vēstuli, mēs piekrītam līguma projektam.",
  },
  ar: {
    attached: ["تجدون المسودة في المرفقات.", "أرفقت العقد الموقّع."],
    dated: [
      ["سنرد يوم الجمعة، 8 يناير 2027.", ["الجمعة، 8 يناير 2027"]],
      ["الجلسة في ٣ مارس.", ["٣ مارس"]],
      ["الموعد ٨/١/٢٠٢٧.", ["٨/١/٢٠٢٧"]],
      ["نلتقي في 3 كانون الثاني.", ["3 كانون الثاني"]],
    ],
    plain: "شكرًا على رسالتكم، نوافق على مسودة العقد.",
  },
};

describe.each(UI_LOCALES)("a draft in %s", (locale) => {
  const { attached, dated, plain } = SAMPLES[locale];

  test.each(attached)("names an attachment: %s", (sentence) => {
    expect(namesAttachment(sentence)).toBe(true);
    expect(namesAttachment(sentence.toUpperCase())).toBe(true);
  });

  test.each(dated)("names its dates whole: %s", (sentence, dates) => {
    expect(datesIn(sentence)).toEqual([...dates]);
    expect(namesAttachment(sentence)).toBe(false);
  });

  test("with neither needs no look", () => {
    expect(checksOf(plain)).toEqual([]);
  });

  test("names every month beside a day", () => {
    const missed = Array.from({ length: 12 }, (_, month) =>
      new Intl.DateTimeFormat(locale, {
        dateStyle: "long",
        timeZone: "UTC",
      }).format(new Date(Date.UTC(2027, month, 8))),
    ).filter((date) => {
      // A full stop at the very end is the sentence's.
      const [found = ""] = datesIn(date);
      return date !== found && date !== `${found}.`;
    });
    expect(missed).toEqual([]);
  });

  test("names every weekday", () => {
    const missed = Array.from({ length: 7 }, (_, day) =>
      new Intl.DateTimeFormat(locale, {
        timeZone: "UTC",
        weekday: "long",
      }).format(new Date(Date.UTC(2027, 0, 4 + day))),
    ).filter((weekday) => datesIn(weekday)[0] !== weekday);
    expect(missed).toEqual([]);
  });
});

test("recognizes attachments with spaces, marks and prefixes", () => {
  for (const draft of [
    "I reattached the form.",
    normalizeUnicode("V příloze.", "NFD"),
    "Voir la pièce\u00a0jointe.",
    "تجدون المُرفَق.",
  ]) {
    expect(namesAttachment(draft)).toBe(true);
  }
  expect(namesAttachment(`${"مرفق".repeat(10_000)}2`)).toBe(false);
});

test("keeps the spelling, marks and year of every date", () => {
  for (const date of [
    normalizeUnicode("8. März 2027", "NFD"),
    "غداً",
    "8.1. 2027",
    "8. 1. 27",
  ]) {
    expect(datesIn(date)).toEqual([date]);
  }
});

test("keeps direction marks, date abbreviations and decomposed endings", () => {
  for (const date of [
    "٨\u200F/١\u200F/٢٠٢٧",
    "8 sty 2027",
    "8 mag 2027",
    "8 set 2027",
    "8 de jun. de 2027",
    "8 de out. de 2027",
    normalizeUnicode("2027. január 8-án", "NFD"),
    normalizeUnicode("január 8-áig", "NFD"),
    "február 5-éig",
  ]) {
    expect(datesIn(date)).toEqual([date]);
  }
});

test("a hyphen between months keeps both dates", () => {
  expect(datesIn("June 15-July 2")).toEqual(["June 15", "July 2"]);
  expect(datesIn("January 8-February 10, 2027")).toEqual([
    "January 8",
    "February 10, 2027",
  ]);
});
