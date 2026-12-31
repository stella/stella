// parser-output-unchanged: Whole-word evidence keeps the recorded outputs of parsers retaining their versions.
// parser-output-unchanged: [case-law-citations] The recorded citation stream is unchanged.
// parser-output-unchanged: [case-law-reviews] The recorded review stream is unchanged.
// Reviewed whole tokens in publisher markup before any spacing repair.
// Vocabulary retains a complete run without licensing neighbouring joins.
export const COURT_WORDS = {
  // Constitutional Court sk-us-*.content.json.gz (decoded XHTML spans).
  sk: [
    // sk-us-i-us-618-2026.content.json.gz, lines 130, 76, 25, 54, 25.
    "rozhodol",
    "možno",
    "takto",
    "práva",
    "veci",
    // sk-us-ii-us-111-2015.content.json.gz, lines 49, 41, 195, 130, 33.
    "odôvodnenie",
    "povinný",
    "nemá",
    "teda",
    "vracia",
    // Police Act § 76a(3), quoted in sk-us-pl-us-10-2014.content.json.gz:737.
    "oprávnený",
    // sk-us-iii-us-298-2018.content.json.gz, lines 296, 115.
    "nepriznáva",
    "povinná",
    // sk-us-pl-us-10-2014.content.json.gz, line 995.
    "priznáva",
    // sk-us-iii-us-5-2019.content.json.gz, line 30.
    "odmieta",
    "bude",
    "budú",
    "dopĺňa",
    "dovolanie",
    "konania",
    "nahradiť",
    "napadnuté",
    "nemajú",
    "náhrada",
    "náhradu",
    "nárok",
    "návrh",
    "odvolanie",
    "odňatia",
    "poučenie",
    "povinnosti",
    "povinnosť",
    "povinné",
    "povinných",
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
    "vylučuje",
    "zakazuje",
    // sk-us-ii-us-111-2015.content.json.gz, decoded XHTML line 85.
    "zamietol",
    "zaplatiť",
    "zaraďuje",
    "zostáva",
    "žaloba",
    "žalobu",
  ],
  // Constitutional Court operative headings in sk-us-codelist.json.gz.
  rulings: ["zamieta", "zrušuje", "pozastavuje"],
  // at-ris-bvwg-beschluss.xml, "zu Recht erkannt".
  de: ["recht"],
  cs: [
    // Printed orders in cz-uohs-2018-R0003.pdf and cz-uohs-2012-R17.pdf.
    "zamítám",
    "měním",
    // statute-recall/documents.json, administrative-justice-code and civil-procedure-code.
    "rozhodl",
    "proto",
    // cz-ns-29-odo-231-2002.web.html.gz, operative part, line 57.
    "odmítá",
    // cz-nss-10-afs-36-2026.html.gz, operative part and reasons.
    "zamítá",
    "důvodů",
    // cz-nss-10-as-226-2019.html.gz, operative part.
    "ruší",
    // cz-nss-5-as-1-2011.html.gz, costs order.
    "nepřiznává",
    // cz-ns-sbirka-19679.html.gz and cz-ns / cz-nss HTML decisions.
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
    // cz-plenary-pl-us-18-15.html.gz:90, visible decision text.
    "vyhovuje",
  ],
  // pl-tk-*.html.gz and HTML body of pl-kis-detail-07-wis-zm.json.gz.
  pl: [
    // pl-tk-case-k-2-26.html.gz, line 1285.
    "zasada",
    // pl-tk-case-k-2-26.html.gz, lines 311, 496.
    "wyrok",
    "postanawia",
    // pl-courts-detail-303939.json.gz, textContent lines 54, 78, 119.
    "oddala",
    "oddalił",
    "uchylił",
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
    // hu-bhgy-kf-700217-2022-7.docx, word/document.xml.
    "ítéli",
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
