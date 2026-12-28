import { expect, test } from "bun:test";
import * as fc from "fast-check";
import { readFileSync } from "node:fs";
import path from "node:path";

import {
  ecjKeywordSpacingNeedsVerbatim,
  type EcjLoadedDocument,
  ecjStatesKeywordChain,
  KEYWORD_JOINING_WORDS,
  loadEcjDocument,
  parseEcjDecisionHtml as uncheckedParseEcjDecisionHtml,
} from "@stll/case-law-parsers/eu-ecj";
import { guardParser } from "@stll/case-law-parsers/parser-reader-guard";
import { assertProperty } from "@stll/property-testing";

const parseEcjDecisionHtml = guardParser(uncheckedParseEcjDecisionHtml);

const parse = (html: string, loaded?: EcjLoadedDocument) =>
  parseEcjDecisionHtml({
    caseNumber: "T-691/14",
    ecli: undefined,
    court: "General Court",
    decisionDate: undefined,
    decisionType: undefined,
    sourceUrl: undefined,
    celex: "62014TJ0691",
    html,
    loaded,
  });

const chainDocument = (chain: string, keywordClass = "coj-index") =>
  `<body><p class='coj-sum-title-1'>HOTĂRÂRE</p><p class='${keywordClass}'>${chain}</p><p class='coj-normal'>Body.</p></body>`;

const chainOf = (chain: string, keywordClass = "coj-index") => {
  const { keywords, keywordChainKeptWhole } = parse(
    chainDocument(chain, keywordClass),
  );
  return { keywords, keptWhole: keywordChainKeptWhole };
};

/** What the suspended-compound rule decided for a chain, null where it had nothing to decide. */
const joiningDecisionOf = (chain: string) =>
  parse(chainDocument(chain)).keywordJoiningDecision;

const NBSP = String.fromCodePoint(0xa0);

/** En dash and em dash: the chain's separators. */
const SEPARATING_DASHES = ["–", "—"] as const;

/** Hyphen, non-breaking hyphen, figure dash, horizontal bar. */
const AMBIGUOUS_DASHES = ["‐", "‑", "‒", "―"] as const;

const JOINING_WORDS = new Set([...KEYWORD_JOINING_WORDS.values()].flat());

/**
 * Keywords as the Court prints them, in either case, some with a hyphen-like
 * character inside a word, which never has a space on both sides. A keyword
 * opening with a word for "and" or "or" is left out: after a hyphen-like
 * character it may begin the second half of a suspended compound.
 */
const keyword = fc.oneof(
  fc.constantFrom(
    "Concurență",
    "Înțelegeri",
    "Abuz de poziție dominantă",
    "Trimitere preliminară într‑un stat membru",
    "Covid‑19‑pandemie",
    "EU:n ja Yhdysvaltojen välinen Privacy Shield ‑järjestely",
    "Article 7(1)(e)(ii) of Regulation No 40/94",
  ),
  fc
    .stringMatching(
      /^[A-Za-zĂÂÎȘȚăâîșț(][A-Za-zĂÂÎȘȚăâîșț0-9 ,.()/]{0,30}[A-Za-zăâîșț.]$/u,
    )
    .map((text) => text.replaceAll(/\s+/gu, " "))
    .filter((text) => !JOINING_WORDS.has(text.split(" ")[0] ?? "")),
);

test("the Romanian chain of T-691/14 gives the 24 keywords its Formex lists", () => {
  // The full recorded xhtml item; its C71Indicateur line sets a no-break
  // space, a non-breaking hyphen and a space between keywords.
  const html = new TextDecoder().decode(
    Bun.gunzipSync(
      readFileSync(
        path.join(
          import.meta.dir,
          "__fixtures__/eu-ecj/62014TJ0691.ro.html.gz",
        ),
      ),
    ),
  );
  // Its spacing survived, so a stored copy needs no verbatim bytes. Checked
  // as a stored reparse checks it, before the parse and on the one load the
  // parse then reads.
  const loaded = loadEcjDocument(html);
  expect(ecjKeywordSpacingNeedsVerbatim(loaded)).toBe(false);
  const { keywords, keywordChainKeptWhole, keywordJoiningDecision } = parse(
    html,
    loaded,
  );
  expect(keywords).toHaveLength(24);
  expect(keywords.slice(0, 3)).toEqual([
    "Concurență",
    "Înțelegeri",
    "Abuz de poziție dominantă",
  ]);
  expect(keywordChainKeptWhole).toBe(false);
  expect(keywordJoiningDecision).toBeNull();
  // The same chain with its no-break spaces flattened has lost what separates
  // them. The verdict reads the chain alone, so it is given only that line
  // rather than the whole page loaded again.
  const chainLine = /<p class="C71Indicateur"[^>]*>[\s\S]*?<\/p>/u.exec(
    html,
  )?.[0];
  if (chainLine === undefined) {
    expect.unreachable("The captured page states its keyword line");
  }
  expect(
    ecjKeywordSpacingNeedsVerbatim(
      loadEcjDocument(`<body>${chainLine.replaceAll(NBSP, " ")}</body>`),
    ),
  ).toBe(true);
});

test("a parse handed the check's load gives what a parse of its own gives, with or without an unset leading label", async () => {
  await assertProperty(
    "a parse handed the check's load gives what a parse of its own gives, with or without an unset leading label",
    fc.property(
      fc.array(keyword, { minLength: 1, maxLength: 4 }),
      fc.constantFrom(...SEPARATING_DASHES),
      fc.boolean(),
      (keywords, dash, unsetLabel) => {
        const page = chainDocument(`(${keywords.join(`${NBSP}${dash} `)})`);
        const html = unsetLabel
          ? page.replace("<body>", "<body><p>null</p>")
          : page;
        expect(parse(html, loadEcjDocument(html))).toEqual(parse(html));
      },
    ),
  );
});

test("a Finnish suspended hyphen between spaces stays inside its keyword and is counted", () => {
  const compound = "Privacy Shield ‑ ja Safe Harbour ‑järjestely";
  expect(
    chainOf(
      `(Henkilötietojen suoja${NBSP}— ${compound}${NBSP}— Riittävä tietosuojan taso)`,
    ),
  ).toEqual({
    keywords: ["Henkilötietojen suoja", compound, "Riittävä tietosuojan taso"],
    keptWhole: true,
  });
  // Alone, the same compound is no chain to split.
  expect(chainOf(`(${compound})`)).toEqual({
    keywords: [compound],
    keptWhole: true,
  });
  // The Court's own keyword line reads the same.
  expect(chainOf(`(${compound})`, "C71Indicateur")).toEqual({
    keywords: [compound],
    keptWhole: true,
  });
  // Set with a no-break space before the hyphen, the compound has the
  // separator's spacing; the joining word after it keeps it whole, alone or
  // in a chain that separates with the same hyphen.
  const nbspCompound = `Privacy Shield${NBSP}‑ ja Safe Harbour${NBSP}‑järjestely`;
  expect(chainOf(`(${nbspCompound})`, "C71Indicateur")).toEqual({
    keywords: [nbspCompound.replaceAll(NBSP, " ")],
    keptWhole: true,
  });
  expect(chainOf(`(Henkilötietojen suoja${NBSP}‑ ${nbspCompound})`)).toEqual({
    keywords: [`Henkilötietojen suoja ‑ ${nbspCompound.replaceAll(NBSP, " ")}`],
    keptWhole: true,
  });
  // Every chain the joining word decided says so, with what was decided.
  expect(joiningDecisionOf(`(${nbspCompound})`)).toBe("kept-whole");
  expect(joiningDecisionOf(`(${compound})`)).toBe("kept-whole");
  expect(
    joiningDecisionOf(`(Henkilötietojen suoja${NBSP}‑ Riittävä taso)`),
  ).toBeNull();
});

test("a lower-case Latin term after the separator is a keyword, also where its first word means 'and' elsewhere", () => {
  for (const term of [
    "ne bis in idem",
    "ex officio",
    "ad hoc",
    "pro rata",
    "a fortiori",
    "e contrario",
    "in dubio pro reo",
    "et al.",
  ]) {
    const chain = `(Cooperare judiciară${NBSP}‑ ${term}${NBSP}‑ Competență)`;
    expect(chainOf(chain)).toEqual({
      keywords: ["Cooperare judiciară", term, "Competență"],
      keptWhole: false,
    });
    // A term opening with a listed word was a decision, and is counted as split.
    expect(joiningDecisionOf(chain)).toBe(
      JOINING_WORDS.has(term.split(" ")[0] ?? "") ? "split" : null,
    );
  }
});

test("an en or em dash splits a chain in either spacing, a hyphen-like character only as its one separator in the Court's spacing, and a hyphen-minus never", async () => {
  await assertProperty(
    "an en or em dash splits a chain in either spacing, a hyphen-like character only as its one separator in the Court's spacing, and a hyphen-minus never",
    fc.property(
      fc.array(keyword, { minLength: 2, maxLength: 6 }),
      fc.constantFrom(...SEPARATING_DASHES),
      fc.constantFrom(...AMBIGUOUS_DASHES),
      fc.constantFrom(NBSP, " "),
      fc.constantFrom(["„", "”"], ["(", ")"], ["«", "»"]),
      fc.constantFrom("coj-index", "C71Indicateur"),
      (keywords, dash, ambiguous, before, [open = "", close = ""], line) => {
        const expected = keywords.map((text) => text.trim());
        const chain = (separator: string) =>
          chainOf(`${open}${keywords.join(separator)}${close}`, line);
        const whole = (separator: string) =>
          expected.join(separator).replaceAll(/\s+/gu, " ");

        expect(chain(`${before}${dash} `).keywords).toEqual(expected);
        expect(chain(`${NBSP}${ambiguous} `)).toEqual({
          keywords: expected,
          keptWhole: false,
        });
        // Ordinary spaces on both sides: a separator or a suspended
        // compound, so not split on a guess.
        expect(chain(` ${ambiguous} `)).toEqual({
          keywords: [whole(` ${ambiguous} `)],
          keptWhole: true,
        });
        expect(chain(`${before}- `)).toEqual({
          keywords: [whole(`${before}- `)],
          keptWhole: false,
        });
      },
    ),
  );
});

test("joining decision is unset when an en or em dash settled the split", () => {
  const { keywords, keywordChainKeptWhole, keywordJoiningDecision } = parse(
    chainDocument("(Topic \u2014 Scope \u2011 et al.)"),
  );
  expect(keywords).toEqual(["Topic", "Scope \u2011 et al."]);
  expect(keywordChainKeptWhole).toBe(true);
  expect(keywordJoiningDecision).toBeNull();
});

test("keyword inventory recognises single-quoted and multi-token keyword classes", () => {
  expect(
    ecjStatesKeywordChain("<p class='C71Indicateur highlighted'>(Topic)</p>"),
  ).toBe(true);
  expect(
    ecjStatesKeywordChain('<p class="foo coj-index bar">(Topic)</p>'),
  ).toBe(true);
  expect(ecjStatesKeywordChain('<p class="coj-index-other">(Topic)</p>')).toBe(
    false,
  );
});

test("stored reparse is allowed when ordinary and no-break spacing keep the compound whole", () => {
  const html = chainDocument(
    "(Privacy Shield \u2011 ja Safe Harbour \u2011järjestely)",
  );
  expect(ecjKeywordSpacingNeedsVerbatim(loadEcjDocument(html))).toBe(false);
  const splitWithNbsp = chainDocument("(Topic \u2011 Scope)");
  expect(ecjKeywordSpacingNeedsVerbatim(loadEcjDocument(splitWithNbsp))).toBe(
    true,
  );
});
