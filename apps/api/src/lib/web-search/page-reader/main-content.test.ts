import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import {
  extractMainContent,
  MAIN_CONTENT_SOURCE,
} from "@/api/lib/web-search/page-reader/main-content";
import type { MainContentExtraction } from "@/api/lib/web-search/page-reader/main-content";

const PAGE_URL = "https://pravni-clanky.invalid/clanky/2026/najem-bytu";

const contentOf = (extraction: MainContentExtraction): string => {
  if (extraction.type !== "content") {
    return panic(`expected content, got ${extraction.type}`);
  }
  return extraction.markdown;
};

const ARTICLE_PAGE = `<!doctype html>
<html lang="cs-CZ">
<head>
  <title>Nová pravidla pro nájem bytu | Právní zpravodaj</title>
  <meta property="og:title" content="Nová pravidla pro nájem bytu">
  <meta property="article:published_time" content="2026-03-14T08:30:00+01:00">
  <link rel="canonical" href="/clanky/najem-bytu">
</head>
<body>
  <header><a href="/">Právní zpravodaj</a><nav><a href="/zpravy">Zprávy</a> <a href="/komentare">Komentáře</a></nav></header>
  <div class="cookie-consent">We use cookies to improve this site. Accept all cookies or manage your preferences in the settings panel.</div>
  <main>
    <article class="post">
      <h1>Nová pravidla pro nájem bytu</h1>
      <p>Novela občanského zákoníku mění pravidla pro skončení nájmu bytu, a to zejména v případech, kdy nájemce opakovaně neplatí nájemné nebo služby spojené s užíváním bytu.</p>
      <p>Pronajímatel bude nově povinen doručit nájemci písemnou výzvu, ve které uvede dlužnou částku, lhůtu k úhradě a poučení o možnosti podat návrh na přezkoumání výpovědi soudem.</p>
      <h2>Co se mění pro nájemce</h2>
      <p>Nájemce získá delší lhůtu k odstranění vady, pokud prokáže, že dluh vznikl v důsledku okolností, které nemohl ovlivnit, například ztráty zaměstnání nebo vážné nemoci.</p>
      <blockquote><p>Cílem úpravy je chránit poctivé nájemce, nikoli ty, kdo nájemné neplatí soustavně.</p></blockquote>
    </article>
    <section class="related-articles"><h3>Související články</h3><ul><li><a href="/a">Kauce a její vrácení po skončení nájmu</a></li><li><a href="/b">Jak zvýšit nájemné podle zákona</a></li></ul></section>
  </main>
  <aside class="sidebar"><h3>Nejčtenější</h3><p><a href="/c">Dědické řízení krok za krokem</a></p></aside>
  <footer><p>© 2026 Právní zpravodaj. Všechna práva vyhrazena.</p></footer>
</body>
</html>`;

const JUDGMENT_PAGE = `<!doctype html>
<html lang="cs">
<head><title>Rozsudek 99 Cdo 1234/2025</title></head>
<body>
  <nav class="breadcrumbs"><a href="/">Rozhodnutí</a> › <a href="/dovolaci-soud">Dovolací soud</a></nav>
  <div id="content">
    <h1>Rozsudek 99 Cdo 1234/2025</h1>
    <table class="metadata">
      <tr><th>Soud</th><th>Datum rozhodnutí</th><th>Spisová značka</th></tr>
      <tr><td>Dovolací soud</td><td>12. 2. 2026</td><td>99 Cdo 1234/2025</td></tr>
    </table>
    <h2>Odůvodnění</h2>
    <ol>
      <li><p>Žalobkyně se žalobou domáhala zaplacení částky 1 250 000 Kč s příslušenstvím z titulu smlouvy o dílo uzavřené dne 3. 5. 2022.</p></li>
      <li><p>Soud prvního stupně žalobě vyhověl, neboť dospěl k závěru, že dílo bylo řádně dokončeno a předáno, a žalovaný neprokázal vady, které by bránily jeho převzetí.</p></li>
      <li><p>Odvolací soud rozsudek soudu prvního stupně potvrdil a ztotožnil se s jeho skutkovými zjištěními i s právním posouzením věci.</p></li>
    </ol>
    <ol start="4">
      <li><p>Dovolání žalovaného není přípustné, protože napadené rozhodnutí je v souladu s ustálenou rozhodovací praxí dovolacího soudu.</p></li>
    </ol>
  </div>
  <footer>Rozhodnutí jsou zveřejňována v anonymizované podobě.</footer>
</body>
</html>`;

const STATUTE_PAGE = `<!doctype html>
<html lang="sk">
<head><title>Zákon o ochrane spotrebiteľa – § 5</title></head>
<body>
  <div class="menu"><a href="/zakony">Zákony</a> <a href="/vyhlasky">Vyhlášky</a> <a href="/hladat">Hľadať</a></div>
  <div class="law-text">
    <h2>§ 5 Informačné povinnosti predávajúceho</h2>
    <ol>
      <li>Predávajúci je povinný pred uzavretím zmluvy informovať spotrebiteľa
        <ol type="a">
          <li>o hlavných vlastnostiach tovaru alebo povahe služby,</li>
          <li>o obchodnom mene a sídle predávajúceho,</li>
          <li>o celkovej cene tovaru vrátane dane z pridanej hodnoty.</li>
        </ol>
      </li>
      <li>Informácie podľa odseku 1 musia byť poskytnuté jasne, zrozumiteľne a v štátnom jazyku, ak sa strany nedohodnú inak.</li>
    </ol>
    <section class="footnotes" role="doc-endnotes"><ol><li id="fn1">Smernica Európskeho parlamentu a Rady 2011/83/EÚ o právach spotrebiteľov.</li></ol></section>
  </div>
</body>
</html>`;

const APP_SHELL_PAGE = `<!doctype html>
<html lang="en">
<head><title>Matter portal</title><script src="/assets/app.js" defer></script></head>
<body>
  <noscript>You need to enable JavaScript to run this app.</noscript>
  <div id="root"></div>
</body>
</html>`;

const JSON_LD_BODY =
  "The regional court held that a notice of termination delivered only by e-mail did not meet the written form the lease agreement required, so the lease continued and the tenant owed no penalty for staying in the flat after the stated date.";

const JSON_LD_PAGE = `<!doctype html>
<html lang="en">
<head>
  <title>Termination by e-mail was not valid</title>
  <script type="application/ld+json">${JSON.stringify({
    "@context": "https://schema.org",
    "@graph": [
      { "@type": "WebSite", name: "Tenancy Notes" },
      {
        "@type": "NewsArticle",
        headline: "Termination by e-mail was not valid",
        datePublished: "2026-01-20",
        articleBody: JSON_LD_BODY,
      },
    ],
  })}</script>
</head>
<body><div class="teaser"><p>Subscribers read the full story.</p></div></body>
</html>`;

describe("main-content extraction", () => {
  test("an article keeps its text and drops navigation, consent banners and related links", () => {
    const extraction = extractMainContent({
      html: ARTICLE_PAGE,
      pageUrl: PAGE_URL,
    });
    const markdown = contentOf(extraction);
    expect(markdown).toContain("Novela občanského zákoníku mění pravidla");
    expect(markdown).toContain("## Co se mění pro nájemce");
    expect(markdown).toContain("> Cílem úpravy je chránit poctivé nájemce");
    for (const boilerplate of [
      "We use cookies",
      "Související články",
      "Kauce a její vrácení",
      "Nejčtenější",
      "Všechna práva vyhrazena",
      "Komentáře",
    ]) {
      expect(markdown).not.toContain(boilerplate);
    }
    expect(extraction).toMatchObject({
      metadata: {
        title: "Nová pravidla pro nájem bytu",
        canonicalUrl: "https://pravni-clanky.invalid/clanky/najem-bytu",
        publishedAt: "2026-03-14T08:30:00+01:00",
        language: "cs-CZ",
      },
    });
  });

  test("a judgment keeps numbered paragraphs, their numbering and its table", () => {
    const markdown = contentOf(
      extractMainContent({ html: JUDGMENT_PAGE, pageUrl: PAGE_URL }),
    );
    expect(markdown).toContain("| Soud | Datum rozhodnutí | Spisová značka |");
    expect(markdown).toContain(
      "| Dovolací soud | 12. 2. 2026 | 99 Cdo 1234/2025 |",
    );
    expect(markdown).toMatch(/^1\. Žalobkyně se žalobou/mu);
    expect(markdown).toMatch(/^3\. Odvolací soud rozsudek/mu);
    expect(markdown).toMatch(/^4\. Dovolání žalovaného není přípustné/mu);
    expect(markdown).not.toContain("Rozhodnutí jsou zveřejňována");
    expect(markdown).not.toContain("›");
  });

  test("a statute keeps nested lists and its endnotes", () => {
    const markdown = contentOf(
      extractMainContent({ html: STATUTE_PAGE, pageUrl: PAGE_URL }),
    );
    expect(markdown).toContain("## § 5 Informačné povinnosti predávajúceho");
    expect(markdown).toMatch(
      /^1\. Predávajúci je povinný pred uzavretím zmluvy/mu,
    );
    // The nested list sits under its parent item, indented past its marker.
    expect(markdown).toMatch(
      /^ {3,}1\. o hlavných vlastnostiach tovaru alebo povahe služby,$/mu,
    );
    expect(markdown).toMatch(/^2\. Informácie podľa odseku 1/mu);
    expect(markdown).toContain("Smernica Európskeho parlamentu a Rady");
    expect(markdown).not.toContain("Vyhlášky");
  });

  test("an app shell that renders with JavaScript asks for a browser", () => {
    expect(
      extractMainContent({ html: APP_SHELL_PAGE, pageUrl: PAGE_URL }),
    ).toMatchObject({
      type: "requires_browser",
      metadata: { title: "Matter portal" },
    });
  });

  test("a page with only a teaser reads the article body its JSON-LD states", () => {
    expect(
      extractMainContent({ html: JSON_LD_PAGE, pageUrl: PAGE_URL }),
    ).toMatchObject({
      type: "content",
      markdown: JSON_LD_BODY,
      source: MAIN_CONTENT_SOURCE.structuredData,
      metadata: { publishedAt: "2026-01-20", language: "en" },
    });
  });

  test("a short page falls back to its description with the title", () => {
    const html = `<html><head><title>Notary fees 2026</title><meta name="description" content="The chamber of notaries published the fee schedule for 2026, including the fees for certified copies, signature verification and the custody of deeds."></head><body><p>Short teaser.</p></body></html>`;
    expect(extractMainContent({ html, pageUrl: PAGE_URL })).toMatchObject({
      type: "content",
      source: MAIN_CONTENT_SOURCE.description,
      markdown:
        "Notary fees 2026\n\nThe chamber of notaries published the fee schedule for 2026, including the fees for certified copies, signature verification and the custody of deeds.",
    });
  });

  test("relative links resolve against the page and links to other schemes are dropped", () => {
    const html = `<html><body><article><p>The full reasoning of the ruling is in <a href="../rozhodnuti/99-cdo-1234-2025">the published decision</a>, and the court also summarised the case for the press in a short note that <a href="data:text/html,note">opens a dialog</a> on the court's own website.</p><p>The decision binds only the parties, but lower courts are expected to follow its reading of the written-form requirement in comparable lease disputes across the country.</p></article></body></html>`;
    const markdown = contentOf(extractMainContent({ html, pageUrl: PAGE_URL }));
    expect(markdown).toContain(
      "[the published decision](https://pravni-clanky.invalid/clanky/rozhodnuti/99-cdo-1234-2025)",
    );
    expect(markdown).toContain("opens a dialog");
    expect(markdown).not.toContain("data:text");
  });
});
