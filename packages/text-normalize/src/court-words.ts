// parser-output-unchanged: Whole-word evidence keeps the recorded outputs of parsers retaining their versions.
// parser-output-unchanged: [case-law-citations] The recorded citation stream is unchanged.
// parser-output-unchanged: [case-law-reviews] The recorded review stream is unchanged.
// Reviewed whole tokens in publisher markup before any spacing repair.
// Unlike INLINE_WORDS these cannot license chunk repair or a neighbouring join.
export const COURT_WORDS = {
  // Constitutional Court sk-us-*.content.json.gz (decoded XHTML) and Slov-Lex HTML acts 40/1964, 513/1991, 311/2001, 300/2005 and 160/2015.
  sk: [
    "bude",
    "budú",
    "dopĺňa",
    "dovolanie",
    "hlavné",
    "konania",
    "nahradiť",
    "napadnuté",
    "nedotýka",
    "nemajú",
    "náhrada",
    "náhradu",
    "nárok",
    "návrh",
    "odkladá",
    "odvolanie",
    "odňatia",
    "poučenie",
    "povinnosti",
    "povinnosť",
    "povinné",
    "povinných",
    "preraďuje",
    "preto",
    "pripúšťa",
    "priznané",
    "proti",
    "právo",
    "príkaz",
    "prípustné",
    "rozhodnutie",
    "rozsudok",
    "slobody",
    "späť",
    "sčasti",
    "súhrnný",
    "sťažnosť",
    "trest",
    "trestu",
    "trov",
    "uznesenie",
    "vinného",
    "vyhovuje",
    "vylučuje",
    "vyzýva",
    "zakazuje",
    // sk-us-ii-us-111-2015.content.json.gz, decoded XHTML line 85.
    "zamietol",
    "zaplatenia",
    "zaplatiť",
    "zaraďuje",
    "znáša",
    "zostáva",
    "žaloba",
    "žalobu",
  ],
  // cz-ns-sbirka-19679.html.gz and cz-ns / cz-nss HTML decisions.
  cs: [
    "odůvodnění",
    "potvrzuje",
    "poučení",
    "přikazuje",
    "vrací",
    "zastavuje",
    "řízení",
    // cz-ns-22-cdo-1717-2000.print.html.gz:58.
    "zrušil",
    // cz-ns-29-odo-231-2002.web.html.gz:129.
    "uložil",
  ],
  // pl-tk-*.html.gz and HTML body of pl-kis-detail-07-wis-zm.json.gz.
  pl: [
    "drobnych",
    "niektórych",
    "ustania",
    "zasad",
    "zasady",
    // pl-courts-detail-303939.json.gz:1, textContent.
    "zasądza",
    "sprawy",
    // pl-courts-detail-common.json.gz:1, textContent.
    "odrzuca",
    // pl-courts-dump-day.json.gz:1, items[5].textContent.
    "uchyla",
    "umarza",
  ],
  hu: [
    // hu-bhgy-decision.docx, word/document.xml:1.
    "bíró",
    "ítéletet",
    "határozat",
    // hu-bhgy-decision.rtf:14.
    "helybenhagyja",
    // hu-bhgy-g-41582-2011-98.rtf:18,20,81,93 (CP1250).
    "elutasítja",
    "kötelezi",
    "keresetében",
    "ellenkérelmében",
  ],
} as const;
