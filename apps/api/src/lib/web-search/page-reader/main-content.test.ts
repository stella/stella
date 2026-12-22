import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import {
  extractMainContent,
  MAIN_CONTENT_SOURCE,
} from "@/api/lib/web-search/page-reader/main-content";
import type { MainContentExtraction } from "@/api/lib/web-search/page-reader/main-content";

const PAGE_URL = "https://pravni-clanky.invalid/clanky/2026/najem-bytu";

const MAX_CHARS = 20_000;

const extract = (html: string): MainContentExtraction =>
  extractMainContent({ html, pageUrl: PAGE_URL, maxChars: MAX_CHARS });

const contentOf = (extraction: MainContentExtraction): string => {
  if (extraction.type !== "content") {
    return panic(`expected content, got ${extraction.type}`);
  }
  return extraction.markdown;
};

const ARTICLE_PAGE = `<!doctype html>
<html lang="cs-CZ">
<head>
  <title>Nová pravidla pro nájem bytu | Ukázkový zpravodaj</title>
  <meta property="og:title" content="Nová pravidla pro nájem bytu">
  <meta property="article:published_time" content="2026-03-14T08:30:00+01:00">
  <link rel="canonical" href="/clanky/najem-bytu">
</head>
<body>
  <header><a href="/">Ukázkový zpravodaj</a><nav><a href="/zpravy">Zprávy</a> <a href="/komentare">Komentáře</a></nav></header>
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
  <footer><p>© 2026 Ukázkový zpravodaj. Všechna práva vyhrazena.</p></footer>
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
      maxChars: MAX_CHARS,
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
    const markdown = contentOf(extract(JUDGMENT_PAGE));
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
    const markdown = contentOf(extract(STATUTE_PAGE));
    expect(markdown).toContain("## § 5 Informačné povinnosti predávajúceho");
    expect(markdown).toMatch(
      /^1\. Predávajúci je povinný pred uzavretím zmluvy/mu,
    );
    // The nested list sits under its parent item, indented past its marker.
    expect(markdown).toMatch(
      /^ {3,}- a\. o hlavných vlastnostiach tovaru alebo povahe služby,$/mu,
    );
    expect(markdown).toMatch(/^2\. Informácie podľa odseku 1/mu);
    expect(markdown).toContain("Smernica Európskeho parlamentu a Rady");
    expect(markdown).not.toContain("Vyhlášky");
  });

  test("an app shell that renders with JavaScript asks for a browser", () => {
    expect(extract(APP_SHELL_PAGE)).toMatchObject({
      type: "requires_browser",
      metadata: { title: "Matter portal" },
    });
  });

  test("a page with only a teaser reads the article body its JSON-LD states", () => {
    expect(extract(JSON_LD_PAGE)).toMatchObject({
      type: "content",
      markdown: JSON_LD_BODY,
      source: MAIN_CONTENT_SOURCE.structuredData,
      metadata: { publishedAt: "2026-01-20", language: "en" },
    });
  });

  test("a short page falls back to its description with the title", () => {
    const html = `<html><head><title>Notary fees 2026</title><meta name="description" content="The chamber of notaries published the fee schedule for 2026, including the fees for certified copies, signature verification and the custody of deeds."></head><body><p>Short teaser.</p></body></html>`;
    expect(extract(html)).toMatchObject({
      type: "content",
      source: MAIN_CONTENT_SOURCE.description,
      markdown:
        "Notary fees 2026\n\nThe chamber of notaries published the fee schedule for 2026, including the fees for certified copies, signature verification and the custody of deeds.",
    });
  });

  test("relative links resolve against the page and links to other schemes are dropped", () => {
    const html = `<html><body><article><p>The full reasoning of the ruling is in <a href="../rozhodnuti/99-cdo-1234-2025">the published decision</a>, and the court also summarised the case for the press in a short note that <a href="data:text/html,note">opens a dialog</a> on the court's own website.</p><p>The decision binds only the parties, but lower courts are expected to follow its reading of the written-form requirement in comparable lease disputes across the country.</p></article></body></html>`;
    const markdown = contentOf(extract(html));
    expect(markdown).toContain(
      "[the published decision](https://pravni-clanky.invalid/clanky/rozhodnuti/99-cdo-1234-2025)",
    );
    expect(markdown).toContain("opens a dialog");
    expect(markdown).not.toContain("data:text");
  });

  test("a server-rendered app page with its text is read, not sent to a browser", () => {
    const html = `<html><head><title>Lease guide</title><script src="/_next/static/main.js"></script></head><body><div id="__next"><main><h1>Ending a lease early</h1><p>A tenant who wants to leave before the agreed date has to give written notice, and the lease ends three months after the landlord receives it unless the agreement says otherwise.</p><p>The landlord may keep the deposit only for unpaid rent or damage beyond ordinary wear, and has to return the rest within a month of the tenant moving out.</p></main></div></body></html>`;
    expect(extract(html)).toMatchObject({
      type: "content",
      metadata: { title: "Lease guide" },
    });
  });

  test("a short page with analytics and JSON-LD scripts is a page, not an app shell", () => {
    const html = `<html><head><title>Office hours</title><script>window.dataLayer = [];</script><script type="application/ld+json">{"@type":"Organization","name":"Example office"}</script></head><body><p>Open on weekdays from 9 to 17.</p><script src="/analytics.js"></script></body></html>`;
    expect(extract(html)).toMatchObject({
      type: "content",
      markdown: "Open on weekdays from 9 to 17.",
    });
  });

  test("a data table keeps its caption and stays a table when cells hold paragraphs", () => {
    const html = `<html><body><article><p>The schedule below lists the court fees that apply to the most common filings in civil proceedings from the first of January.</p><table><caption>Court fees</caption><tr><th>Filing</th><th>Fee</th></tr><tr><td><p>Statement of claim</p><p>up to the value of the claim</p></td><td>5 %</td></tr><tr><td><p>Appeal</p><p>against a judgment</p></td><td>the same as the claim</td></tr></table></article></body></html>`;
    const markdown = contentOf(extract(html));
    expect(markdown).toContain("**Court fees**");
    expect(markdown).toContain("| Filing | Fee |");
    expect(markdown).toMatch(
      /^\| Statement of claim .*up to the value of the claim.*\| 5 % \|$/mu,
    );
  });

  test("a layout table is read as blocks and keeps its caption", () => {
    const html = `<html><body><table><caption>Notice of the district office</caption><tr><td><table><tr><td><a href="/">Home</a></td></tr></table></td><td><p>The district office announces that the land register will be closed on the last working day of the month for the annual reconciliation of records.</p><p>Applications filed on that day will be processed in the order received on the next working day.</p></td></tr></table></body></html>`;
    const markdown = contentOf(extract(html));
    expect(markdown).toContain("Notice of the district office");
    expect(markdown).toMatch(/^The district office announces/mu);
    expect(markdown).toMatch(/^Applications filed on that day/mu);
  });

  test("notes the article links to are kept wherever the page puts them", () => {
    const html = `<html><body><article><h1>Výklad § 2235</h1><p>Nájemce je povinen platit nájemné včas a řádně, jinak se vystavuje riziku výpovědi z nájmu ze strany pronajímatele<sup><a href="#pozn-1">1</a></sup>, a to i bez výpovědní doby.</p><p>Soudy tuto povinnost vykládají přísně, ale přihlížejí k důvodům prodlení a k tomu, zda nájemce dluh uhradil dříve, než mu výpověď došla.</p></article><footer class="paticka"><ol class="poznamky"><li id="pozn-1">Srov. rozsudek dovolacího soudu sp. zn. 99 Cdo 1234/2025.</li></ol><p>Kontakt a podmínky užití</p></footer></body></html>`;
    const markdown = contentOf(extract(html));
    expect(markdown).toContain("Srov. rozsudek dovolacího soudu");
    expect(markdown).not.toContain("Kontakt a podmínky");
  });

  test("CJK prose counts by what it says, not by its character count", () => {
    const prose =
      "租赁合同解除时，出租人应当在承租人搬离后一个月内返还押金，但可以扣除未付的租金和超出正常损耗的损坏费用。承租人提前解除合同的，应当提前三个月书面通知出租人，否则应当赔偿出租人因此遭受的损失。";
    const description =
      "A summary in another language of how a residential lease ends early: the notice the tenant has to give, the period after which the lease ends, what the landlord may keep from the deposit, and when the rest of the deposit has to be returned to the tenant.";
    const html = `<html><head><title>租赁合同</title><meta name="description" content="${description}"></head><body><article><p>${prose}</p></article></body></html>`;
    expect(extract(html)).toMatchObject({ type: "content", markdown: prose });
  });

  test("a document nested past what a browser builds is refused, not walked", () => {
    const html = `<html><body>${"<div>".repeat(50_000)}text</body></html>`;
    expect(extract(html)).toEqual({ type: "too_complex" });
  });

  test("content past the requested length is left out and marked truncated", () => {
    const paragraph =
      "<p>Soud přezkoumal napadené rozhodnutí v rozsahu, který vymezil dovolatel, a dospěl k závěru, že odvolací soud posoudil otázku platnosti výpovědi správně.</p>";
    const html = `<html><body><article>${paragraph.repeat(400)}</article></body></html>`;
    const extraction = extractMainContent({
      html,
      pageUrl: PAGE_URL,
      maxChars: 1000,
    });
    expect(extraction).toMatchObject({ type: "content", truncated: true });
    expect(contentOf(extraction).length).toBeLessThan(2000);
    expect(contentOf(extract(html)).length).toBeGreaterThan(20_000);
  });

  test("script text is dropped exactly where the parser ends it", () => {
    const secret = "window.leaked = true;";
    const lead =
      "<p>Smluvní strany se dohodly, že nájemce zaplatí nájemné vždy do pátého dne měsíce, a to bezhotovostně na účet pronajímatele.</p>";
    const after =
      "<p>Pronajímatel může nájem vypovědět, je-li nájemce v prodlení s placením nájemného alespoň tři měsíce.</p>";
    const pages = [
      // Lowercasing İ changes its length: positions must come from the
      // original text, not a lowercased copy.
      `<p>${"İ".repeat(40)}</p>${lead}<script>${secret}</script>${after}`,
      // `</scripted` does not end a script.
      `${lead}<script>var tag = "</scripted>"; ${secret}</script>${after}`,
      // A `<script` in a comment or an attribute starts no script.
      `${lead}<!-- <script> -->${after}<script>${secret}</script>`,
      `<div data-note="<script>">${lead}${after}</div><script>${secret}</script>`,
    ];
    for (const page of pages) {
      const markdown = contentOf(extract(`<html><body>${page}</body></html>`));
      expect(markdown).toContain("Smluvní strany se dohodly");
      expect(markdown).toContain("Pronajímatel může nájem vypovědět");
      expect(markdown).not.toContain("leaked");
    }
  });

  test("a page cut at its length limit never ends in half a character", () => {
    const emoji = "\u{1F4DC}".repeat(400_000);
    for (const opening of ["<html><body><p>", "<html><body><p>x"]) {
      const extraction = extractMainContent({
        html: `${opening}${emoji}</p></body></html>`,
        pageUrl: PAGE_URL,
        maxChars: 1_000_000,
      });
      expect(extraction).toMatchObject({ type: "content", truncated: true });
      expect(contentOf(extraction).isWellFormed()).toBe(true);
    }
  });

  test("a page of thousands of scripts is refused, not rewritten", () => {
    const html = `<html><body>${"<script></script>".repeat(50_000)}<p>x</p></body></html>`;
    expect(extract(html)).toEqual({ type: "too_complex" });
  });

  test("the script budget counts elements in any ASCII case, as the tokenizer does", () => {
    // MAX_RAW_TEXT_ELEMENTS in main-content.ts.
    const budget = 5000;
    const rawText = (count: number) =>
      Array.from({ length: count }, (_, index) =>
        index % 2 === 0 ? "<ScRiPt>var a;</sCrIpT>" : "<STYLE>p{}</sTyLe>",
      ).join("");
    const text =
      "Smluvní strany se dohodly, že nájemce uhradí nájemné vždy do pátého dne kalendářního měsíce. ".repeat(
        4,
      );
    const page = (count: number) =>
      `<html><body>${rawText(count)}<article><p>${text}</p></article></body></html>`;
    expect(contentOf(extract(page(budget)))).toContain("Smluvní strany");
    expect(extract(page(budget + 1))).toEqual({ type: "too_complex" });
  });
});
