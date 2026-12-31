// parser-output-unchanged: Whole-word evidence keeps the recorded outputs of parsers retaining their versions.
// parser-output-unchanged: [case-law-citations] The recorded citation stream is unchanged.
// parser-output-unchanged: [case-law-reviews] The recorded review stream is unchanged.
// Each group names one publisher original in letter-spacing-fixtures.test.ts.
export const COURT_WORDS = {
  at_ris_bvwg_beschluss: "recht",
  cz_ns_25_cdo_803_2003: "nepřiznává vyhlašuje",
  cz_ns_sbirka_19679: "přikazuje",
  cz_plenary_pl_us_29_11: `odmítá odůvodnění potvrzuje poučení proto rozhodl ruší vrací vylučuje
    řízení`,
  cz_uohs_2026_R0137: "měním zamítá zamítám",
  hu_bhgy_decision: "helybenhagyja ítéletet",
  hu_bhgy_g_41582_2011_98: "bíró elutasítja határozat kötelezi",
  hu_bhgy_kf_700217_2022_7: "ítéli",
  pl_courts_dump_day: `koszty nakazuje nakazują obciąża oddala oddalił odmawia odrzuca orzeka
    oskarżona oskarżony postanawia postanawiają postanowienie powód
    powódka pozwana pozwany przekazuje przyznaje skarżący skazuje sprawa
    sprawy stwierdza uchyla uchylił umarza ustala utrzymuje uwzględnia
    uzasadnienie uznaje winna winnego winni winny wymierza wyrok zasad
    zasada zasady zasądza zmienia zobowiązuje zwalnia`,
  sk_codes: "môže odkladá",
  sk_us_codelist: `dovolanie konania nahradiť nemá neplatné nepripúšťa nepriznáva náhrada
    náhradu nárok návrh obvinený obžalovaný odmieta odvolanie odôvodnenie
    oprávnená oprávnený poučenie povinnosti povinnosť povinné povinných
    pozastavuje prerušuje priznáva proti práva právo príkaz rozhodnutie
    rozsudok styk súhrnný sťažnosť trest trestu trov trovy uznesenie veci
    vinné vinný vracia vyhovuje zakazuje zamieta zaplatiť zastavuje zmene
    zrušuje úhrnný žaloba`,
  sk_us_ii_us_111_2015: "spáchal zamietol",
  sk_us_iii_us_298_2018: `bude možno nemajú povinná povinný preto pripúšťa prípustné rozhodol
    späť takto teda zrušil žalobca žalobu`,
  sk_us_pl_us_15_98: `budú dopĺňa neurčuje odporca priznané rozhodujú uložil určujú zveruje`,
  cz_ns_29_odo_231_2002: "oprávněná",
  cz_ns_8_tdo_245_2026: "obviněná obviněný odmítají potvrzují",
  cz_ns_sbirka_14095: "obžalované obžalovaní",
  cz_nss_10_as_226_2019: "navrhovatel navrhovatelka odpůrce povinny",
  cz_nss_22_as_35_2026: "pozastavují přiznává",
  cz_nss_5_as_1_2011: "nepovoluje povoluje",
  cz_nss_9_as_264_2020_51: `nařizuje náklady nález oprávněn oprávněné postupuje povinen povinna
    povinni rozhoduje rozsudek stížnost stěžovatel stěžovatelka ukládá
    upravuje usnesení uznává vinna výrok žalobce žalobkyně žalovaná
    žalované žalovaní žalovaný`,
  pl_kio_content_9302: "uwzględniają zmieniają",
  pl_tk_case_k_2_26: "orzekają zarządza",
  sk_courts_2t_103_2020: "vinného",
  sk_us_i_us_618_2026: "žalobkyňa",
  sk_us_iii_us_5_2019: "oprávneného",
  sk_us_pl_us_10_2014: `konštatuje mení navrhovateľ neobmedzuje neustanovuje nevyhovuje
    nevylučuje obmedzuje odkazuje oprávnené oprávnení potvrdzuje povinní
    povoľuje ukladá ustanovuje ustanovujú uznávajú vyhlasuje zaväzuje`,
  sk_us_pl_us_1_2021: `neupravuje odsudzuje prikazuje spáchala sťažovateľ uznáva vinným
    vyhlasujú vylučujú vyslovuje`,
  statutes: `oprávněna oprávněni oprávnění oprávněný povinného schvaluje určuje
    zrušují`,
  uoou_sk_annual_report_2025: "potvrdzujú schvaľuje",
} as const;

// These forms occur in the sampled Slovak clauses, not as isolated words
// in the publisher fixtures. Keep that evidence separate from COURT_WORDS.
export const CLAUSE_PIECES = [
  "spáchali",
  "vinní",
  "vinná",
  "vinnú",
  "vinných",
  "zato",
] as const;

export const courtWordsIn = (group: string): string[] => group.split(/\s+/u);

export const WHOLE_WORDS: ReadonlySet<string> = new Set([
  ...Object.values(COURT_WORDS).flatMap(courtWordsIn),
  ...CLAUSE_PIECES,
]);
