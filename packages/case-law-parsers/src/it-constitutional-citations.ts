// parser-output-unchanged: Only Italian court references use this reader. Czech judgments and the US opinion and record streams keep their existing readers.

// parser-output-unchanged: [case-law-citations] Only the inactive Italian court gains references. Existing citation sources retain their extraction rules.
import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";

export type ItalianPrintedKind = "S" | "O" | "U";

export type ItalianConstitutionalCitation = {
  citationText: string;
  sectionIndex: number;
  start: number;
  end: number;
  identifierType: typeof DECISION_IDENTIFIER_TYPES.ECLI;
  identifierValue: `ECLI:IT:COST:${number}:${number}`;
  citedDecisionTypeHint: "judgment" | "order" | null;
  printedKind: ItalianPrintedKind;
  year: number;
  number: number;
};

export type ItalianCitationExtractionStats = {
  extracted: number;
  rejectedNonCc: number;
  skippedFuture: number;
  skippedSelf: number;
  skippedUnclear: number;
};

export type ExtractItalianCitationsOptions = {
  /** Decision year of the citing decision; citations to later years are skipped. */
  decisionYear?: number | undefined;
  /** Decision number of the citing decision; self-citations are skipped. */
  decisionNumber?: number | undefined;
  /** Optional mutable counters populated when provided. */
  stats?: ItalianCitationExtractionStats | undefined;
};

export type ItalianCitationSection = {
  index: number;
  text: string;
};

const MONTHS_SRC =
  "gennaio|febbraio|marzo|aprile|maggio|giugno|luglio|agosto|settembre|ottobre|novembre|dicembre|genn\\.?|febbr\\.?|mar\\.?|apr\\.?|mag\\.?|giu\\.?|lug\\.?|ago\\.?|sett\\.?|ott\\.?|nov\\.?|dic\\.?";

const HEAD_RE =
  /(?<![\p{L}\d_])(sentenz[ae]|sentt\.?|sent\.|ordinanz[ae]|ordd\.?|ord\.|decision[ei]|pronun[cz]i[ae])(?=[\s,;)\d]|$)/giu;

const POS_CC_RE =
  /(?<![\p{L}\d_])(?:questa\s+(?:stessa\s+)?Corte|Corte\s+costituzionale|Corte\s+cost\.|C\.\s*cost\.|della\s+Consulta|giudice\s+delle\s+leggi|giurisprudenza\s+costituzionale|giurisprudenza\s+di\s+questa\s+Corte|(?:sentenz[ae]|ordinanz[ae]|pronun[cz]i[ae]|decision[ei])\s+costituzional[ei]|propri[ae]\s+(?:sentenz[ae]|ordinanz[ae]|pronun[cz]i[ae]|decision[ei])|questo\s+Collegio|già\s+dichiarat[aeo]\s+(?:(?:costituzionalmente\s+)?illegittim[aeo]|(?:manifestamente\s+)?(?:non\s+fondat[aeo]|infondat[aeo]|inammissibil[ei]))\s+con)(?=[^\p{L}\d_]|$)/giu;

const SOFT_CC_RE =
  /(?<![\p{L}\d_])(?:la|della|dalla|alla|nella)\s+Corte\b(?!\s+(?:di\s+(?:cassazione|appello|assise|giustizia|conti)|d['’]appello|d['’]assise|dei\s+conti|europea|EDU|suprema|militare|internazionale|rimettente|a\s+qua|federale|costituzionale\s+(?:federale|tedesca|spagnola|austriaca|francese)))/giu;

const OTHER_NAMED_CORTE_RE =
  /(?<![\p{L}\d_])(?:Corte\s+di\s+(?:cassazione|appello|assise|giustizia|conti)|Corte\s+d['’]appello|Corte\s+d['’]assise|Corte\s+dei\s+conti|Corte\s+europea|Corte\s+EDU|Corte\s+suprema|Suprema\s+Corte|Corte\s+militare|Corte\s+internazionale|Corte\s+rimettente|Corte\s+costituzionale\s+(?:federale|tedesca|spagnola|austriaca))(?=[^\p{L}\d_]|$)/giu;

const OTHER_COURT_SRC =
  "(?<![\\p{L}\\d_])(?:" +
  "Corte\\s+di\\s+cassazione|Cassazione|Cass\\.|" +
  "Suprema\\s+Corte|Corte\\s+suprema|" +
  "Sezioni\\s+unite|SS\\.?\\s*UU\\.?|Sez\\.\\s*un\\.|" +
  "Sezione\\s+(?:prima|seconda|terza|quarta|quinta|sesta|settima|ottava|nona|civile|penale|lavoro|tributaria|specializzata|staccata|giurisdizionale|disciplinare|fallimentare|[IVX]+|\\d+)|" +
  "Sez\\.\\s*(?:[IVX]+|\\d+|civ\\.?|pen\\.?|lav\\.?|trib\\.?|gip|gup)|" +
  "Consiglio\\s+di\\s+Stato|Cons\\.\\s*Stato|Adunanza\\s+plenaria|Ad\\.\\s*plen\\.|" +
  "Consiglio\\s+di\\s+giustizia\\s+amministrativa|C\\.?G\\.?A\\.?|" +
  "Tribunale\\s+amministrativo(?:\\s+regionale)?|T\\.?A\\.?R\\.?|" +
  "Tribunale\\s+(?:superiore\\s+delle\\s+acque|regionale\\s+delle\\s+acque|militare|di\\s+sorveglianza|per\\s+i\\s+minorenni|ordinario|di\\b|del\\b|civile|penale|dell['’]Unione)|Trib\\.|" +
  "Corte\\s+dei\\s+conti|Corte\\s+di\\s+appello|Corte\\s+d['’]appello|Corte\\s+di\\s+assise|Corte\\s+d['’]assise|Corte\\s+militare|" +
  "Corte\\s+di\\s+giustizia|Corte\\s+europea|Corte\\s+EDU|CEDU|CGUE|C\\.G\\.U\\.E\\.|C\\.E\\.D\\.U\\.|" +
  "Grande\\s+Camera|contro\\s+Italia|c\\.\\s*Italia|" +
  "Corte\\s+internazionale|Corte\\s+penale\\s+internazionale|" +
  "Corte\\s+costituzionale\\s+(?:federale|tedesca|spagnola|austriaca|belga|polacca|ungherese|portoghese|croata|slovena|rumena|ceca)|" +
  "Bundesverfassungsgericht|Tribunal\\s+Constitucional|Conseil\\s+constitutionnel|Supreme\\s+Court|" +
  "Pretore|Pretura|Giudice\\s+di\\s+pace|Giudice\\s+per\\s+le\\s+indagini|Giudice\\s+dell['’]udienza|Giudice\\s+istruttore|Giudice\\s+tutelare|Giudice\\s+dell['’]esecuzione|Magistrato\\s+di\\s+sorveglianza|" +
  "Commissione\\s+tributaria|Comm\\.\\s*trib\\.|Commissione\\s+centrale|Commissione\\s+europea|Commissione\\s+UE|Consiglio\\s+dell['’]Unione|Consiglio\\s+superiore\\s+della\\s+magistratura|CSM|" +
  "giurisprudenza\\s+di\\s+legittimit[àa]|giudice\\s+di\\s+legittimit[àa]|giurisprudenza\\s+amministrativa|giudice\\s+amministrativo|giurisprudenza\\s+ordinaria|giudice\\s+ordinario|giudice\\s+tributario|giudice\\s+contabile|giudice\\s+del\\s+lavoro|giudice\\s+di\\s+merito|giudice\\s+dell['’]appello|giudice\\s+di\\s+primo\\s+grado" +
  ")(?=[^\\p{L}\\d_]|$)";

const OTHER_COURT_RE = new RegExp(OTHER_COURT_SRC, "giu");

const REFERRING_ACTOR_SRC =
  "(?<![\\p{L}\\d_])(?:" +
  "giudice\\s+a\\s+quo|giudice\\s+rimettente|giudice\\s+remittente|" +
  "autorit[àa]\\s+(?:giurisdizionale\\s+)?rimettente|autorit[àa]\\s+giudiziaria(?:\\s+rimettente)?|" +
  "Corte\\s+rimettente|collegio\\s+rimettente|giudici\\s+rimettenti|giudici\\s+a\\s+quibus|" +
  "lo\\s+stesso\\s+rimettente|il\\s+rimettente|dal\\s+rimettente|del\\s+rimettente" +
  ")(?=[^\\p{L}\\d_]|$)";

const REFERRING_ACTOR_RE = new RegExp(REFERRING_ACTOR_SRC, "giu");

const ADMIN_ISSUER_SRC =
  "(?<![\\p{L}\\d_])(?:" +
  "Ministro|Ministero|Prefetto|Prefettura|Sindaco|Questore|Questura|Commissario|" +
  "Protezione\\s+civile|Intendente\\s+di\\s+finanza|Ufficio\\s+del\\s+registro|Agenzia\\s+delle\\s+entrate|" +
  "Autorit[àa]\\s+garante|AGCM|ARERA|ANAC|CONSOB|Giunta\\s+regionale|Consiglio\\s+regionale|Comune\\s+di\\b|" +
  "Presidente\\s+del\\s+Consiglio\\s+dei\\s+ministri|Presidente\\s+della\\s+Giunta|Presidente\\s+della\\s+Regione" +
  ")(?=[^\\p{L}\\d_]|$)";

const ADMIN_ISSUER_RE = new RegExp(ADMIN_ISSUER_SRC, "giu");

const NON_CC_MOD_RE =
  /(?<![\p{L}\d_])(?:di\s+rimessione|di\s+rinvio\s+a\s+giudizio|di\s+convalida|di\s+custodia|di\s+sequestro|di\s+archiviazione|di\s+demolizione|di\s+sgombero|di\s+requisizione|di\s+occupazione|di\s+sospensione\s+cautelare|di\s+condanna|di\s+assoluzione|di\s+fallimento|di\s+divorzio|di\s+separazione|di\s+patteggiamento|di\s+primo\s+grado|di\s+secondo\s+grado|di\s+appello|di\s+merito|di\s+legittimit[àa]|impugnat[ae]|gravat[ae]|appellat[ae]|oppost[ae]|cassat[ae]|riformat[ae]|confermat[ae]\s+in\s+appello|ministerial[ei]|sindacal[ei]|prefettizi[ae]|commissarial[ei]|presidenzial[ei]|dirigenzial[ei]|comunal[ei]|provincial[ei]|regional[ei]|governativ[ae]|amministrativ[ae]|cautelar[ei]|contingibil[ei]|ingiunzione|ingiuntiv[ae]|esecutiv[ae]|arbitral[ei]|quadro|delegat[ae]|iscritt[ae]\s+al|in\s+epigrafe|indicat[ae]\s+in\s+epigrafe|di\s+cui\s+in\s+epigrafe)(?=[^\p{L}\d_]|$)/iu;

const LAW_STOP_RE =
  /(?<![\p{L}\d_])(?:legg[ei]|l\.\s*r\.|l\.\s*cost\.|decreto|d\.l\.|d\.-l\.|d\.lgs\.|d\.P\.R\.|DPR|R\.D\.|r\.d\.l\.|d\.m\.|d\.P\.C\.M\.|art\.|artt\.|articol[oi]|comma|commi|Gazzetta|G\.U\.|regolamento|direttiva|codice|tabella|allegato|delibera|deliberazione|circolare|reg\.\s*ord\.|r\.o\.|reg\.\s*ric\.|registro)(?=[^\p{L}\d_]|$)/iu;

const CC_PRECEDENT_BEFORE_RE =
  /(?<![\p{L}\d_])(?:ex\s+plurimis|ex\s+multis|cfr\.|v\.|vedi|si\s+ved[ae]n?o?|tra\s+le\s+(?:altre|tante|molte|più\s+recenti)|fra\s+le\s+(?:altre|tante|molte)|da\s+ultimo|da\s+ultima|per\s+tutte|già\s+(?:dichiarat|decis|esaminat|scrutinat|ritenut|affermat|rilevat)|manifestamente\s+(?:infondat|inammissibil)|restituzione\s+(?:degli\s+)?atti|questa\s+Corte|Corte\s+costituzionale|della\s+Corte|dalla\s+Corte|la\s+Corte|sentenz[ae]|sentt?\.|pronun[cz]i[ae]|decision[ei])(?=[^\p{L}\d_]|$)/iu;

const RO_STRONG_BEFORE_RE =
  /(?:(?<![\p{L}\d_])(?:reg\.?\s*ord\.?|registro\s+(?:delle\s+)?ordinanze|r\.o\.)\s*$|\b(?:di\s+cui\s+a(?:ll['’]|lla\s+|lle\s+)|nascent[ei]\s+da(?:ll['’]|lla\s+|lle\s+)|conseguit[aeio]\s+a(?:ll['’]|lla\s+|lle\s+))$|\b(?:sollevat[aeio]|promoss[aeio]|introdott[aeio]|propost[aeio]|investit[aeo])\s+(?:con|da(?:ll['’]|lla|lle))\s*(?:l['’]|la\s+|le\s+|precedent[ei]\s+)?$|\b(?:impugnat[aeio]|legittimit[àa]\s+costituzionale)\s+(?:congiuntamente\s+)?(?:dell['’]|della\s+|delle\s+|l['’]|la\s+|le\s+)?(?:già\s+citat[ae]\s+)?$)/iu;

const RO_TRAILING_RE =
  /^\s*(?:,\s*(?:\(\s*)?|\(\s*)?(?:(?:R\.O\.|r\.o\.|reg\.?\s*ord\.?|registro\s+(?:delle\s+)?ordinanze)(?=[^\p{L}\d_]|$)|emess[ae]\s+(?:il\b|l['’]\d|in\s+data)|(?:che\s+)?(?:ha|hanno|è\s+stat[ao]|sono\s+stat[ei])\s+(?:sollevat[aeio]|spiegato\s+intervento)|sollevava|rimetteva|proponeva|ha\s+proposto|ha\s+promosso|ha\s+spiegato|iscritt[ae]\s+al|di\s+sospettare)|^\s*;\s*Giudice\s+relatore\b/iu;

const RIGHT_ISSUER_PREFIX_RE =
  /^\s*(?:,\s*)?(?:(?:emess[ae]|pronunciat[ae]|res[ae]|adottat[ae]|pubblicat[ae]|depositat[ae])\s+)?(?:d[ae]ll['’]\s*|d[ae]l(?:la|lo|le|gli|i)?\s+|da\s+|presso\s+|di\s+|(?:con\s+l[ae]\s+qual[ei]|con\s+cui|nell[ae]\s+qual[ei])\s+(?:il\s+|la\s+|lo\s+|l['’]|le\s+|i\s+|gli\s+)?)?(?:(?:stess[oa]|medesim[oa]|detto|detta|predetto|predetta)\s+)?/iu;

const RIGHT_CC_PREFIX_RE =
  /^\s*(?:,\s*)?(?:(?:res[ae]|emess[ae]|pronunciat[ae])\s+)?(?:di\s+|da\s+|d[ae]lla\s+)?/iu;

const ALLOWED_MOD_ONCE_RE =
  /^\s+(?:di\s+questa\s+(?:stessa\s+)?Corte|della\s+(?:stessa\s+)?Corte(?:\s+costituzionale)?|della\s+Consulta|costituzional[ei]|interpretativ[ae](?:\s+di\s+(?:rigetto|accoglimento))?|additiv[ae](?:\s+di\s+principio)?|manipolativ[ae]|sostitutiv[ae]|dichiarativ[ae]|monito|pilota|di\s+(?:rigetto|accoglimento|inammissibilit[àa]|manifesta\s+inammissibilit[àa]|infondatezza|manifesta\s+infondatezza|restituzione\s+(?:degli\s+)?atti|correzione(?:\s+di\s+errore\s+materiale)?|rinvio\s+pregiudiziale|ammissibilit[àa]|autorimessione|estinzione|riunione)|cit(?:at[ae]|\.)|predett[ae]|richiamat[ae]|menzionat[ae]|suindicat[ae]|suddett[ae])/iu;

const CONNECTOR_TOKEN_RE =
  /^(?:,\s*|;\s*|\s+(?:e|ed|o|ovvero|nonché|nonche['’]|oltre\s+(?:che|a)|come\s+pure|così\s+come|ex\s+plurimis|ex\s+multis|da\s+ultimo|da\s+ultima|tra\s+le\s+(?:altre|tante|molte|più\s+recenti)|fra\s+le\s+(?:altre|tante|molte|più\s+recenti)|tra\s+(?:molte|tutte|altre)|fra\s+(?:molte|tutte|altre)|per\s+tutte|v\.\s+anche|cfr\.\s+anche|v\.|cfr\.|vedi(?:\s+anche)?|si\s+ved[ae]n?o?|già|in\s+particolare|specie|segnatamente|ad\s+esempio|ad\s+es\.|nello\s+stesso\s+senso|in\s+senso\s+conforme|conform[ei]|analogamente|parimenti|successivamente|poi|infine|più\s+(?:di\s+)?recente(?:mente)?|di\s+recente|ancora|altresì|pure|anche|inoltre|di\s+questa\s+Corte|della\s+Corte(?:\s+costituzionale)?|cit\.|citat[ae])(?=\s|,|;|$))/iu;

const MID_HEAD_RE =
  /^(?:(?:con|in|nella|nelle|dalla|dalle|della|delle)\s+)?(?:l['’]|la\s+|le\s+|altra\s+|altre\s+|successiv[ae]\s+|precedent[ei]\s+|recent[ei]\s+|coev[ae]\s+)?(sentenz[ae]|sentt\.?|sent\.|ordinanz[ae]|ordd\.?|ord\.|decision[ei]|pronun[cz]i[ae])(?=[\s,;)\d]|$)/iu;

const DATE_FIRST_RE = new RegExp(
  `^(?:del\\s+|dell['’]\\s*)?(\\d{1,2})(?:\\s*[-–\\u2014/]\\s*\\d{1,2})?[°º]?\\s+(?:${MONTHS_SRC})\\s+((?:19|20)\\d{2})(?:,\\s*|\\s+)(?:n(?:n\\.?|\\.|°|º)|num(?:m\\.?|\\.)|numer[oi])\\s*(\\d{1,5})\\b`,
  "iu",
);

const SLASH_ITEM_RE = new RegExp(
  `^(?:(?:n(?:n\\.?|\\.|°|º)|num(?:m\\.?|\\.)|numer[oi])\\s*)?(\\d{1,5})\\s*/\\s*((?:19|20)?\\d{2})\\b(?!\\s*/|\\s*(?:CE|CEE|UE|C\\.E\\.|U\\.E\\.|EURATOM|${MONTHS_SRC})\\b)`,
  "iu",
);

const RANGE_NUM_RE =
  /^(?:(?:n(?:n\.?|\.|°|º)|num(?:m\.?|\.)|numer[oi])\s*)?(?:da\s+|dal\s+)?(\d{1,5})(?:\s*[-–—]\s*|\s+a\s+)(\d{1,5})\b(?!\s*\/|\s*\.\d)/iu;

const N_NUM_RE =
  /^(?:n(?:n\.?|\.|°|º)|num(?:m\.?|\.)|numer[oi])\s*(\d{1,5})\b(?!\s*\/|\s*\.\d)/iu;

const BARE_NUM_RE = new RegExp(
  `^(\\d{1,5})\\b(?!\\s*/|\\s*\\.\\d|\\s*(?:°|º|%|euro|lire|mila|milioni|giorni|mesi|anni|comma|commi|${MONTHS_SRC})\\b)`,
  "iu",
);

const YEAR_DATE_SUFFIX_RE = new RegExp(
  `^(?:del\\s+|dell['’]\\s*)(\\d{1,2})(?:\\s*[-–\\u2014/]\\s*\\d{1,2})?[°º]?\\s+(?:${MONTHS_SRC})\\s+((?:19|20)\\d{2})\\b`,
  "iu",
);

const YEAR_DEL_SUFFIX_RE = new RegExp(
  `^(?:del(?:\\s+l['’]anno)?\\s+|dell['’]anno\\s+|(?:,\\s*)?anno\\s+)(?:((?:19|20)\\d{2})|'(\\d{2}))\\b(?!\\s+(?:${MONTHS_SRC})\\b)`,
  "iu",
);

const YEAR_SLASH_SUFFIX_RE = new RegExp(
  `^\\s*/\\s*((?:19|20)?\\d{2})\\b(?!\\s*/|\\s*(?:CE|CEE|UE|C\\.E\\.|U\\.E\\.|EURATOM|${MONTHS_SRC})\\b)`,
  "iu",
);

const YEAR_STESSO_RE =
  /^(?:del\s+\d{1,2}\s+)?(?:dello\s+stesso\s+(?:mese\s+ed\s+)?anno|del\s+medesimo\s+(?:mese\s+ed\s+)?anno)\b/iu;

const EXTRA_DATE_NUM_RE = new RegExp(
  `^(?:,\\s*|\\s+(?:e|ed)\\s+)(?:n\\.?\\s*)?(\\d{1,5})\\b(?!\\s*(?:/|del\\b|${MONTHS_SRC}\\b))`,
  "iu",
);

const RO_OWN_1 =
  /\b(?:reg\.\s*ord\.|r\.o\.|registro\s+(?:delle\s+)?ordinanze)\s*(?:n(?:n\.?|\.)?\s*)?(\d{1,5})\s*(?:del\s+|\/\s*)((?:19|20)?\d{2})\b/giu;
const RO_OWN_GROUP_BEFORE_REG =
  /(?:\biscritt[ae]\s+(?:rispettivamente\s+)?a[il]\s+|(?:,\s*|\be\s+)(?:a[il]\s+)?)(?:n(?:n\.?|\.)?|numer[oi])\s+([\d,;eEdDaA–—-]+(?:\s+[\d,;eEdDaA–—-]+){0,40})\s+(?:del\s+)?(?:registro\s+(?:delle\s+)?ordinanze|reg\.\s*ord\.|r\.o\.)\s+(?:dell['’]anno\s+|del\s+)?((?:19|20)?\d{2})\b/giu;
const RO_OWN_GROUP_AFTER_REG =
  /\b(?:reg\.\s*ord\.|r\.o\.|registro\s+(?:delle\s+)?ordinanze)\s+(?:n(?:n\.?|\.)?|numer[oi])\s+([\d,;eEdDaA–—-]+(?:\s+[\d,;eEdDaA–—-]+){0,40})\s+(?:dell['’]anno\s+|del\s+)((?:19|20)?\d{2})\b/giu;
const RO_CALENDAR_HEADER_RE = new RegExp(
  `\\b(?:Udienza\\s+\\d{1,2}[°º]?\\s+(?:${MONTHS_SRC})\\s+(?:19|20)\\d{2}|seguenti\\s+procedimenti\\s*:)`,
  "iu",
);
const RO_CALENDAR_FOOTER_RE = /\bGiudice\s+relatore\b/iu;

const MAX_RANGE_EXPANSION = 20;

const kindFromWord = (word: string): ItalianPrintedKind => {
  const low = word.toLowerCase();
  if (low.startsWith("sent")) {
    return "S";
  }
  if (low.startsWith("ord")) {
    return "O";
  }
  return "U";
};

const decisionTypeHintOf = (
  kind: ItalianPrintedKind,
): "judgment" | "order" | null => {
  if (kind === "S") {
    return "judgment";
  }
  if (kind === "O") {
    return "order";
  }
  return null;
};

const expandYear = (yearRaw: string, maxYear: number): number | null => {
  const parsed = parseIntegerToken(yearRaw).unwrapOr(-1);
  if (parsed < 0) {
    return null;
  }
  if (yearRaw.length === 4) {
    return parsed >= 1956 && parsed <= maxYear ? parsed : null;
  }
  if (yearRaw.length === 2) {
    if (parsed >= 56 && parsed <= 99) {
      return 1900 + parsed;
    }
    const candidate = 2000 + parsed;
    return candidate <= maxYear ? candidate : null;
  }
  return null;
};

const addRegisterNumberList = (
  numsRaw: string,
  yr: number,
  keys: Set<string>,
): void => {
  const tokens = numsRaw.split(/(?:,|;|\b(?:e|ed)\b)/iu);
  for (const rawTok of tokens) {
    const tok = rawTok.trim();
    if (!tok) {
      continue;
    }
    const rangeMatch =
      /^(?:da\s+|dal\s+)?(\d{1,5})(?:\s*[-–—]\s*|\s+a\s+)(\d{1,5})$/iu.exec(
        tok,
      );
    if (rangeMatch) {
      const a = parseIntegerToken(rangeMatch[1] ?? "").unwrapOr(0);
      const b = parseIntegerToken(rangeMatch[2] ?? "").unwrapOr(0);
      if (a > 0 && b >= a && b - a <= 50) {
        for (let n = a; n <= b; n++) {
          keys.add(`${yr}:${n}`);
        }
      }
      continue;
    }
    const n = parseIntegerToken(tok).unwrapOr(0);
    if (n > 0) {
      keys.add(`${yr}:${n}`);
    }
  }
};

const extractOwnRoKeys = (
  sections: readonly ItalianCitationSection[],
  maxYear: number,
): Set<string> => {
  const keys = new Set<string>();
  for (const { text } of sections) {
    RO_OWN_1.lastIndex = 0;
    for (const m of text.matchAll(RO_OWN_1)) {
      const num = parseIntegerToken(m[1] ?? "").unwrapOr(0);
      const yr = expandYear(m[2] ?? "", maxYear);
      if (num > 0 && yr !== null) {
        keys.add(`${yr}:${num}`);
      }
    }
    for (const pat of [RO_OWN_GROUP_BEFORE_REG, RO_OWN_GROUP_AFTER_REG]) {
      pat.lastIndex = 0;
      for (const m of text.matchAll(pat)) {
        const yr = expandYear(m[2] ?? "", maxYear);
        if (yr !== null) {
          addRegisterNumberList(m[1] ?? "", yr, keys);
        }
      }
    }
  }
  return keys;
};

const isDocketCalendarEntry = (
  text: string,
  headStart: number,
  chainEnd: number,
): boolean => {
  const before = text.slice(Math.max(0, headStart - 2500), headStart);
  const after = text.slice(chainEnd, Math.min(text.length, chainEnd + 600));
  if (RO_CALENDAR_HEADER_RE.test(before) && RO_CALENDAR_FOOTER_RE.test(after)) {
    return true;
  }
  const lineStart = text.lastIndexOf("\n", headStart - 1) + 1;
  const linePrefix = text.slice(lineStart, headStart);
  if (!/^\s*[-–—]\s*$/u.test(linePrefix)) {
    return false;
  }
  return (
    RO_CALENDAR_HEADER_RE.test(before) || RO_CALENDAR_FOOTER_RE.test(after)
  );
};

const lastMatchEnd = (re: RegExp, input: string): number => {
  re.lastIndex = 0;
  let last = -1;
  for (let m = re.exec(input); m !== null; m = re.exec(input)) {
    last = m.index + m[0].length;
  }
  return last;
};

const firstMatchStart = (re: RegExp, input: string): number => {
  re.lastIndex = 0;
  const m = re.exec(input);
  return m ? m.index : -1;
};

const hasMatch = (re: RegExp, input: string): boolean => {
  re.lastIndex = 0;
  return re.test(input);
};

const sliceClauseRight = (
  text: string,
  pos: number,
  maxChars: number,
): string => {
  const chunk = text.slice(pos, Math.min(text.length, pos + maxChars));
  const cut = /[);:?!]/u.exec(chunk);
  return cut ? chunk.slice(0, cut.index) : chunk;
};

const matchesRightIssuer = (
  rightSlice: string,
  kind: ItalianPrintedKind,
): boolean => {
  const pref = RIGHT_ISSUER_PREFIX_RE.exec(rightSlice);
  const rest = rightSlice.slice(pref ? pref[0].length : 0);
  if (firstMatchStart(OTHER_COURT_RE, rest) === 0) {
    return true;
  }
  if (firstMatchStart(REFERRING_ACTOR_RE, rest) === 0) {
    return true;
  }
  return kind !== "S" && firstMatchStart(ADMIN_ISSUER_RE, rest) === 0;
};

const matchesRightCcAttached = (rightSlice: string): boolean => {
  const pref = RIGHT_CC_PREFIX_RE.exec(rightSlice);
  const rest = rightSlice.slice(pref ? pref[0].length : 0);
  return firstMatchStart(POS_CC_RE, rest) === 0;
};

type CitationForm =
  "n_del" | "slash" | "date_first" | "no_n_del" | "stesso_anno";

type CandidateCheckArgs = {
  text: string;
  headStart: number;
  itemEnd: number;
  chainEnd: number;
  kind: ItalianPrintedKind;
  num: number;
  year: number;
  form: CitationForm;
  modText: string;
  ownRo: ReadonlySet<string>;
  inCcChain: boolean;
  chainMaxNum: number;
};

const isReferringOrderContext = ({
  text,
  immLeft,
  itemEnd,
  chainEnd,
  modHasCc,
}: {
  text: string;
  immLeft: string;
  itemEnd: number;
  chainEnd: number;
  modHasCc: boolean;
}): boolean => {
  if (
    /(?<![\p{L}\d_])(?:reg\.?\s*ord\.?|registro\s+(?:delle\s+)?ordinanze|r\.o\.)\s*$/iu.test(
      immLeft,
    )
  ) {
    return true;
  }
  if (modHasCc) {
    return false;
  }
  if (RO_STRONG_BEFORE_RE.test(immLeft)) {
    return true;
  }
  const chainRight = text.slice(chainEnd, Math.min(text.length, chainEnd + 85));
  const itemRight = text.slice(itemEnd, Math.min(text.length, itemEnd + 85));
  return RO_TRAILING_RE.test(chainRight) || RO_TRAILING_RE.test(itemRight);
};

const isExcludedByRightOrHighNumber = ({
  text,
  headStart,
  kind,
  modHasCc,
  rightCtx,
  chainRightCtx,
  rightPos,
  chainMaxNum,
}: {
  text: string;
  headStart: number;
  kind: ItalianPrintedKind;
  modHasCc: boolean;
  rightCtx: string;
  chainRightCtx: string;
  rightPos: number;
  chainMaxNum: number;
}): "reject" | "accept" | "continue" => {
  if (
    !modHasCc &&
    (matchesRightIssuer(rightCtx.slice(0, 120), kind) ||
      matchesRightIssuer(chainRightCtx.slice(0, 120), kind))
  ) {
    return "reject";
  }
  if (
    !modHasCc &&
    rightPos === -1 &&
    NON_CC_MOD_RE.test(rightCtx.slice(0, 45).replace(/^\s*(?:,\s*)?/u, ""))
  ) {
    return "reject";
  }
  if (modHasCc || matchesRightCcAttached(rightCtx.slice(0, 55))) {
    return "accept";
  }
  if (chainMaxNum >= 1500) {
    const wideLeft = text.slice(Math.max(0, headStart - 450), headStart);
    const wPos = lastMatchEnd(POS_CC_RE, wideLeft);
    const wOther = lastMatchEnd(OTHER_COURT_RE, wideLeft);
    if (wPos === -1 || wOther > wPos || wideLeft.length - wPos > 80) {
      return "reject";
    }
  }
  return "continue";
};

const resolveSubClauseCcPos = ({
  text,
  headStart,
  subLeft,
}: {
  text: string;
  headStart: number;
  subLeft: string;
}): number => {
  const posInSub = lastMatchEnd(POS_CC_RE, subLeft);
  let softInSub = lastMatchEnd(SOFT_CC_RE, subLeft);
  if (softInSub !== -1) {
    const beforeSoft = text.slice(
      Math.max(0, headStart - 350),
      headStart - subLeft.length + softInSub,
    );
    if (
      lastMatchEnd(OTHER_NAMED_CORTE_RE, beforeSoft) >
      lastMatchEnd(POS_CC_RE, beforeSoft)
    ) {
      softInSub = -1;
    }
  }
  return Math.max(posInSub, softInSub);
};

const passesKindSpecificGate = ({
  kind,
  year,
  num,
  form,
  ownRo,
  inCcChain,
  bestCcSub,
  leftCtx,
  subLeft,
  shortLeft,
  rightPos,
  rightSoftPos,
}: {
  kind: ItalianPrintedKind;
  year: number;
  num: number;
  form: CitationForm;
  ownRo: ReadonlySet<string>;
  inCcChain: boolean;
  bestCcSub: number;
  leftCtx: string;
  subLeft: string;
  shortLeft: string;
  rightPos: number;
  rightSoftPos: number;
}): boolean => {
  if (kind !== "S" && ownRo.has(`${year}:${num}`)) {
    // A number that stands in the case's own register (never a "sentenza") stays ONLY when
    // the text explicitly names it as a decision of THIS court.
    return (
      lastMatchEnd(POS_CC_RE, subLeft) !== -1 ||
      (rightPos !== -1 && rightPos <= 45)
    );
  }
  if (kind === "O" && form === "no_n_del") {
    return (
      inCcChain ||
      bestCcSub !== -1 ||
      (rightPos !== -1 && rightPos <= 45) ||
      CC_PRECEDENT_BEFORE_RE.test(subLeft.slice(-70))
    );
  }
  if (kind === "U") {
    const otherW = lastMatchEnd(OTHER_COURT_RE, leftCtx);
    const posW = Math.max(
      lastMatchEnd(POS_CC_RE, leftCtx),
      lastMatchEnd(SOFT_CC_RE, leftCtx),
    );
    if (otherW > posW) {
      return false;
    }
    return (
      inCcChain ||
      posW !== -1 ||
      (rightPos !== -1 && rightPos <= 55) ||
      (rightSoftPos !== -1 && rightSoftPos <= 45) ||
      /\b(?:coeva|propri[ae]|sua|sue|precedent[ei]|richiamat[ae]|predett[ae]|cit(?:at[ae]|\.)|recent[ei])\s+$/iu.test(
        shortLeft,
      )
    );
  }
  return true;
};

const isExcludedByLeftContext = ({
  text,
  headStart,
  kind,
  form,
  immLeft,
  shortLeft,
  leftCtx,
  subLeft,
  inParens,
  lastOpenP,
  otherInSub,
  bestCcSub,
  rightCtx,
  rightPos,
  rightSoftPos,
}: {
  text: string;
  headStart: number;
  kind: ItalianPrintedKind;
  form: CitationForm;
  immLeft: string;
  shortLeft: string;
  leftCtx: string;
  subLeft: string;
  inParens: boolean;
  lastOpenP: number;
  otherInSub: number;
  bestCcSub: number;
  rightCtx: string;
  rightPos: number;
  rightSoftPos: number;
}): boolean => {
  if (otherInSub > bestCcSub) {
    return true;
  }
  if (kind !== "S" && lastMatchEnd(ADMIN_ISSUER_RE, shortLeft) > bestCcSub) {
    return true;
  }
  if (
    kind === "O" &&
    lastMatchEnd(REFERRING_ACTOR_RE, immLeft) >
      Math.max(
        lastMatchEnd(POS_CC_RE, immLeft),
        lastMatchEnd(SOFT_CC_RE, immLeft),
      ) &&
    !CC_PRECEDENT_BEFORE_RE.test(subLeft.slice(-60))
  ) {
    return true;
  }
  if (inParens && bestCcSub === -1 && otherInSub === -1) {
    const beforeParen = leftCtx.slice(0, lastOpenP);
    const bpSlice = beforeParen.slice(beforeParen.lastIndexOf(";") + 1);
    const otherBp = lastMatchEnd(OTHER_COURT_RE, bpSlice);
    const posBp = Math.max(
      lastMatchEnd(POS_CC_RE, bpSlice),
      lastMatchEnd(SOFT_CC_RE, bpSlice),
    );
    if (
      otherBp > posBp &&
      (form === "date_first" || bpSlice.length - otherBp <= 65)
    ) {
      return true;
    }
  }
  if (/\b(?:stessa|medesima)\s+Corte\b/iu.test(subLeft)) {
    const wideLeft = text.slice(Math.max(0, headStart - 450), headStart);
    if (
      lastMatchEnd(OTHER_NAMED_CORTE_RE, wideLeft) >
      lastMatchEnd(POS_CC_RE, wideLeft)
    ) {
      return true;
    }
  }
  if (form === "date_first") {
    const otherW = lastMatchEnd(OTHER_COURT_RE, leftCtx);
    const posW = Math.max(
      lastMatchEnd(POS_CC_RE, leftCtx),
      lastMatchEnd(SOFT_CC_RE, leftCtx),
    );
    if (
      otherW > posW ||
      (posW === -1 &&
        rightPos === -1 &&
        rightSoftPos === -1 &&
        hasMatch(OTHER_COURT_RE, rightCtx.slice(0, 85)))
    ) {
      return true;
    }
  }
  return false;
};

const isCorteCostituzionaleCitation = ({
  text,
  headStart,
  itemEnd,
  chainEnd,
  kind,
  num,
  year,
  form,
  modText,
  ownRo,
  inCcChain,
  chainMaxNum,
}: CandidateCheckArgs): boolean => {
  if (year < 1956 || num <= 0) {
    return false;
  }
  const immLeft = text.slice(Math.max(0, headStart - 70), headStart);
  const shortLeft = text.slice(Math.max(0, headStart - 40), headStart);
  const modHasCc =
    hasMatch(POS_CC_RE, modText) || hasMatch(SOFT_CC_RE, modText);

  if (kind === "O" && isDocketCalendarEntry(text, headStart, chainEnd)) {
    return false;
  }
  if (
    kind === "O" &&
    isReferringOrderContext({ text, immLeft, itemEnd, chainEnd, modHasCc })
  ) {
    return false;
  }
  if (
    !modHasCc &&
    (NON_CC_MOD_RE.test(modText) || NON_CC_MOD_RE.test(shortLeft))
  ) {
    return false;
  }

  const rightCtx = sliceClauseRight(text, itemEnd, 115);
  const chainRightCtx = sliceClauseRight(text, chainEnd, 115);
  const rightPos = firstMatchStart(POS_CC_RE, rightCtx);
  const rightSoftPos = firstMatchStart(SOFT_CC_RE, rightCtx);

  const rightVerdict = isExcludedByRightOrHighNumber({
    text,
    headStart,
    kind,
    modHasCc,
    rightCtx,
    chainRightCtx,
    rightPos,
    chainMaxNum,
  });
  if (rightVerdict !== "continue") {
    return rightVerdict === "accept";
  }

  const leftCtx = text.slice(Math.max(0, headStart - 240), headStart);
  const lastSemi = leftCtx.lastIndexOf(";");
  const lastOpenP = leftCtx.lastIndexOf("(");
  const lastCloseP = leftCtx.lastIndexOf(")");
  const inParens = lastOpenP > lastCloseP;
  const subLeft = leftCtx.slice(
    Math.max(lastSemi + 1, inParens ? lastOpenP + 1 : 0),
  );

  const otherInSub = lastMatchEnd(OTHER_COURT_RE, subLeft);
  const bestCcSub = resolveSubClauseCcPos({ text, headStart, subLeft });
  if (
    isExcludedByLeftContext({
      text,
      headStart,
      kind,
      form,
      immLeft,
      shortLeft,
      leftCtx,
      subLeft,
      inParens,
      lastOpenP,
      otherInSub,
      bestCcSub,
      rightCtx,
      rightPos,
      rightSoftPos,
    })
  ) {
    return false;
  }
  if (
    !passesKindSpecificGate({
      kind,
      year,
      num,
      form,
      ownRo,
      inCcChain,
      bestCcSub,
      leftCtx,
      subLeft,
      shortLeft,
      rightPos,
      rightSoftPos,
    })
  ) {
    return false;
  }
  return !/(?<![\p{L}\d_])(?:Gazzetta\s+Ufficiale|G\.U\.)\s*$/iu.test(immLeft);
};

type PendingItem = {
  num: number;
  kind: ItalianPrintedKind;
  form: CitationForm;
  start: number;
  headStart: number;
  modText: string;
};

type ChainItem = PendingItem & {
  year: number;
  end: number;
};

type ChainScanState = {
  text: string;
  maxYear: number;
  cur: number;
  chainEnd: number;
  curKind: ItalianPrintedKind;
  curHeadStart: number;
  curMod: string;
  pending: PendingItem[];
  chainItems: ChainItem[];
  lastYear: number | null;
  firstToken: boolean;
  stats: ItalianCitationExtractionStats | undefined;
};

const consumeAllowedMods = (
  text: string,
  start: number,
): { end: number; modText: string } => {
  let cur = start;
  for (let i = 0; i < 3; i++) {
    const m = ALLOWED_MOD_ONCE_RE.exec(text.slice(cur));
    if (!m) {
      break;
    }
    cur += m[0].length;
  }
  return { end: cur, modText: text.slice(start, cur) };
};

const isWhitespace = (ch: string | undefined): boolean =>
  ch === " " || ch === "\t" || ch === "\n" || ch === "\r";

const consumeWsColon = (text: string, start: number): number => {
  let cur = start;
  while (cur < text.length && (isWhitespace(text[cur]) || text[cur] === ":")) {
    cur++;
  }
  return cur;
};

const consumeWs = (text: string, start: number): number => {
  let cur = start;
  while (cur < text.length && isWhitespace(text[cur])) {
    cur++;
  }
  return cur;
};

const consumeConnector = (text: string, start: number): number => {
  let cur = start;
  for (let i = 0; i < 6; i++) {
    const m = CONNECTOR_TOKEN_RE.exec(text.slice(cur));
    if (!m || m[0].length === 0) {
      break;
    }
    cur += m[0].length;
  }
  return cur;
};

const flushPendingWithYear = (
  state: ChainScanState,
  year: number | null,
  endPos: number,
  overrideForm?: CitationForm,
): void => {
  if (year !== null) {
    for (const p of state.pending) {
      state.chainItems.push({
        ...p,
        form: overrideForm ?? p.form,
        year,
        end: endPos,
      });
    }
    state.lastYear = year;
  } else if (state.stats) {
    state.stats.skippedUnclear += state.pending.length;
  }
  state.pending.length = 0;
  state.cur = endPos;
  state.chainEnd = endPos;
};

const tryConsumePendingYearSuffix = (state: ChainScanState): boolean => {
  if (state.pending.length === 0) {
    return false;
  }
  const curNw = consumeWs(state.text, state.cur);
  const sliceNw = state.text.slice(curNw);

  const mYd = YEAR_DATE_SUFFIX_RE.exec(sliceNw);
  if (mYd) {
    flushPendingWithYear(
      state,
      expandYear(mYd[2] ?? "", state.maxYear),
      curNw + mYd[0].length,
    );
    return true;
  }
  const mYs = YEAR_DEL_SUFFIX_RE.exec(sliceNw);
  if (mYs) {
    flushPendingWithYear(
      state,
      expandYear(mYs[1] ?? mYs[2] ?? "", state.maxYear),
      curNw + mYs[0].length,
    );
    return true;
  }
  const mYsl = YEAR_SLASH_SUFFIX_RE.exec(state.text.slice(state.cur));
  if (mYsl) {
    flushPendingWithYear(
      state,
      expandYear(mYsl[1] ?? "", state.maxYear),
      state.cur + mYsl[0].length,
      "slash",
    );
    return true;
  }
  const mYst = YEAR_STESSO_RE.exec(sliceNw);
  if (mYst && state.lastYear !== null) {
    flushPendingWithYear(
      state,
      state.lastYear,
      curNw + mYst[0].length,
      "stesso_anno",
    );
    return true;
  }
  return false;
};

const startsWithItemToken = (probe: string): boolean =>
  DATE_FIRST_RE.test(probe) ||
  SLASH_ITEM_RE.test(probe) ||
  RANGE_NUM_RE.test(probe) ||
  N_NUM_RE.test(probe) ||
  BARE_NUM_RE.test(probe);

const tryAdvanceConnectorAndMidHead = (state: ChainScanState): boolean => {
  const nextCur = consumeConnector(state.text, state.cur);
  if (nextCur === state.cur) {
    return false;
  }
  const connStr = state.text.slice(state.cur, nextCur);
  if (LAW_STOP_RE.test(connStr) || hasMatch(OTHER_COURT_RE, connStr)) {
    return false;
  }
  const afterConn = consumeWs(state.text, nextCur);
  const mMh = MID_HEAD_RE.exec(state.text.slice(afterConn));
  if (!mMh) {
    state.cur = afterConn;
    return true;
  }
  const newKind = kindFromWord(mMh[1] ?? "");
  if (
    newKind === "O" &&
    /(?<![\p{L}\d_])(?:reg\.?|registro)\s*$/iu.test(connStr)
  ) {
    return false;
  }
  const mhStart = afterConn + mMh[0].lastIndexOf(mMh[1] ?? "");
  const mhEnd = afterConn + mMh[0].length;
  const mod2 = consumeAllowedMods(state.text, mhEnd);
  const afterMh = consumeWsColon(state.text, mod2.end);
  if (!startsWithItemToken(state.text.slice(afterMh))) {
    return false;
  }
  state.curKind = newKind;
  state.curHeadStart = mhStart;
  state.curMod = mod2.modText;
  state.cur = afterMh;
  return true;
};

const consumeDateFirstToken = (
  state: ChainScanState,
  mDf: RegExpExecArray,
): void => {
  const yr = expandYear(mDf[2] ?? "", state.maxYear);
  const num = parseIntegerToken(mDf[3] ?? "").unwrapOr(0);
  const endP = state.cur + mDf[0].length;
  if (yr !== null && num > 0) {
    state.chainItems.push({
      num,
      year: yr,
      kind: state.curKind,
      form: "date_first",
      start: state.cur,
      end: endP,
      headStart: state.curHeadStart,
      modText: state.curMod,
    });
    state.lastYear = yr;
  } else if (state.stats) {
    state.stats.skippedUnclear += 1;
  }
  state.cur = endP;
  state.chainEnd = endP;
  let mExtra = EXTRA_DATE_NUM_RE.exec(state.text.slice(state.cur));
  while (mExtra) {
    const exNum = parseIntegerToken(mExtra[1] ?? "").unwrapOr(0);
    const exEnd = state.cur + mExtra[0].length;
    if (yr !== null && exNum > 0) {
      state.chainItems.push({
        num: exNum,
        year: yr,
        kind: state.curKind,
        form: "date_first",
        start: state.cur,
        end: exEnd,
        headStart: state.curHeadStart,
        modText: state.curMod,
      });
    } else if (state.stats) {
      state.stats.skippedUnclear += 1;
    }
    state.cur = exEnd;
    state.chainEnd = exEnd;
    mExtra = EXTRA_DATE_NUM_RE.exec(state.text.slice(state.cur));
  }
  state.firstToken = false;
};

const tryConsumeItemToken = (state: ChainScanState): boolean => {
  const slice = state.text.slice(state.cur);

  const mDf = DATE_FIRST_RE.exec(slice);
  if (mDf) {
    consumeDateFirstToken(state, mDf);
    return true;
  }

  const mSl = SLASH_ITEM_RE.exec(slice);
  if (mSl) {
    const itemStart = state.cur;
    const num = parseIntegerToken(mSl[1] ?? "").unwrapOr(0);
    const yr = expandYear(mSl[2] ?? "", state.maxYear);
    const endP = itemStart + mSl[0].length;
    if (yr !== null && num > 0) {
      flushPendingWithYear(state, yr, endP, "slash");
      state.chainItems.push({
        num,
        year: yr,
        kind: state.curKind,
        form: "slash",
        start: itemStart,
        end: endP,
        headStart: state.curHeadStart,
        modText: state.curMod,
      });
      state.firstToken = false;
      return true;
    }
  }

  const mRng = RANGE_NUM_RE.exec(slice);
  if (mRng) {
    const rStart = parseIntegerToken(mRng[1] ?? "").unwrapOr(0);
    const rEnd = parseIntegerToken(mRng[2] ?? "").unwrapOr(0);
    const endP = state.cur + mRng[0].length;
    if (rStart > 0 && rEnd > rStart && rEnd - rStart <= MAX_RANGE_EXPANSION) {
      for (let n = rStart; n <= rEnd; n++) {
        state.pending.push({
          num: n,
          kind: state.curKind,
          form: "n_del",
          start: state.cur,
          headStart: state.curHeadStart,
          modText: state.curMod,
        });
      }
      state.cur = endP;
      state.chainEnd = endP;
      state.firstToken = false;
      return true;
    }
    if (rStart > 0 && rEnd > rStart && state.stats) {
      state.stats.skippedUnclear += 1;
    }
  }

  const mNn = N_NUM_RE.exec(slice);
  if (mNn) {
    const num = parseIntegerToken(mNn[1] ?? "").unwrapOr(0);
    const endP = state.cur + mNn[0].length;
    if (num > 0) {
      state.pending.push({
        num,
        kind: state.curKind,
        form: "n_del",
        start: state.cur,
        headStart: state.curHeadStart,
        modText: state.curMod,
      });
    }
    state.cur = endP;
    state.chainEnd = endP;
    state.firstToken = false;
    return true;
  }

  const mBn = BARE_NUM_RE.exec(slice);
  if (mBn) {
    const num = parseIntegerToken(mBn[1] ?? "").unwrapOr(0);
    const endP = state.cur + mBn[0].length;
    if (num > 0) {
      const form: CitationForm =
        !state.firstToken && state.pending.length > 0 ? "n_del" : "no_n_del";
      state.pending.push({
        num,
        kind: state.curKind,
        form,
        start: state.cur,
        headStart: state.curHeadStart,
        modText: state.curMod,
      });
    }
    state.cur = endP;
    state.chainEnd = endP;
    state.firstToken = false;
    return true;
  }

  return false;
};

const emitAcceptedChainItems = ({
  text,
  sectionIndex,
  chainItems,
  chainEnd,
  ownRo,
  decisionYear,
  decisionNumber,
  stats,
  results,
}: {
  text: string;
  sectionIndex: number;
  chainItems: readonly ChainItem[];
  chainEnd: number;
  ownRo: ReadonlySet<string>;
  decisionYear: number | undefined;
  decisionNumber: number | undefined;
  stats: ItalianCitationExtractionStats | undefined;
  results: ItalianConstitutionalCitation[];
}): void => {
  let chainMaxNum = 0;
  for (const it of chainItems) {
    if (it.num > chainMaxNum) {
      chainMaxNum = it.num;
    }
  }
  let acceptedInChain = false;
  for (const it of chainItems) {
    if (decisionYear !== undefined && it.year > decisionYear) {
      if (stats) {
        stats.skippedFuture += 1;
      }
      continue;
    }
    if (
      decisionYear !== undefined &&
      decisionNumber !== undefined &&
      it.year === decisionYear &&
      it.num === decisionNumber
    ) {
      if (stats) {
        stats.skippedSelf += 1;
      }
      continue;
    }
    const accepted = isCorteCostituzionaleCitation({
      text,
      headStart: it.headStart,
      itemEnd: it.end,
      chainEnd,
      kind: it.kind,
      num: it.num,
      year: it.year,
      form: it.form,
      modText: it.modText,
      ownRo,
      inCcChain: acceptedInChain,
      chainMaxNum,
    });
    if (!accepted) {
      if (stats) {
        stats.rejectedNonCc += 1;
      }
      continue;
    }
    acceptedInChain = true;
    if (stats) {
      stats.extracted += 1;
    }
    results.push({
      citationText: text.slice(it.start, it.end),
      sectionIndex,
      start: it.start,
      end: it.end,
      identifierType: DECISION_IDENTIFIER_TYPES.ECLI,
      identifierValue: `ECLI:IT:COST:${it.year}:${it.num}`,
      citedDecisionTypeHint: decisionTypeHintOf(it.kind),
      printedKind: it.kind,
      year: it.year,
      number: it.num,
    });
  }
};

const extractSectionCitations = ({
  section,
  ownRo,
  maxYear,
  decisionYear,
  decisionNumber,
  stats,
}: {
  section: ItalianCitationSection;
  ownRo: ReadonlySet<string>;
  maxYear: number;
  decisionYear: number | undefined;
  decisionNumber: number | undefined;
  stats: ItalianCitationExtractionStats | undefined;
}): ItalianConstitutionalCitation[] => {
  const { index: sectionIndex, text } = section;
  const results: ItalianConstitutionalCitation[] = [];
  let pos = 0;

  while (pos < text.length) {
    HEAD_RE.lastIndex = pos;
    const mHead = HEAD_RE.exec(text);
    if (!mHead) {
      break;
    }
    const headStart = mHead.index;
    const headEnd = headStart + mHead[0].length;
    const initialKind = kindFromWord(mHead[1] ?? "");

    if (
      initialKind === "O" &&
      /(?<![\p{L}\d_])(?:reg\.?|registro(?:\s+delle)?|r\.)\s*$/iu.test(
        text.slice(Math.max(0, headStart - 20), headStart),
      )
    ) {
      pos = headEnd;
      continue;
    }

    const modInfo = consumeAllowedMods(text, headEnd);
    const startCur = consumeWsColon(text, modInfo.end);
    const state: ChainScanState = {
      text,
      maxYear,
      cur: startCur,
      chainEnd: startCur,
      curKind: initialKind,
      curHeadStart: headStart,
      curMod: modInfo.modText,
      pending: [],
      chainItems: [],
      lastYear: null,
      firstToken: true,
      stats,
    };

    while (state.cur < text.length) {
      if (!state.firstToken) {
        if (tryConsumePendingYearSuffix(state)) {
          continue;
        }
        if (!tryAdvanceConnectorAndMidHead(state)) {
          break;
        }
      }
      if (!tryConsumeItemToken(state)) {
        break;
      }
    }

    if (state.pending.length > 0 && stats) {
      stats.skippedUnclear += state.pending.length;
    }

    if (state.chainItems.length > 0) {
      emitAcceptedChainItems({
        text,
        sectionIndex,
        chainItems: state.chainItems,
        chainEnd: state.chainEnd,
        ownRo,
        decisionYear,
        decisionNumber,
        stats,
        results,
      });
      pos = Math.max(headEnd, state.chainEnd);
    } else {
      pos = Math.max(headEnd, state.cur);
    }
  }
  return results;
};

/**
 * Extract Italian Constitutional Court (`Corte costituzionale`) decision
 * citations from a decision's sections, returning exact UTF-16 offsets in the
 * unmodified section text and canonical `ECLI:IT:COST:<year>:<number>` targets.
 */
export const extractItalianConstitutionalCitations = (
  sections: readonly ItalianCitationSection[],
  options: ExtractItalianCitationsOptions = {},
): ItalianConstitutionalCitation[] => {
  const maxYear = Math.max(options.decisionYear ?? 2026, 2026);
  const ownRo = extractOwnRoKeys(sections, maxYear);
  const out: ItalianConstitutionalCitation[] = [];
  for (const section of sections) {
    if (!section.text.trim()) {
      continue;
    }
    for (const item of extractSectionCitations({
      section,
      ownRo,
      maxYear,
      decisionYear: options.decisionYear,
      decisionNumber: options.decisionNumber,
      stats: options.stats,
    })) {
      out.push(item);
    }
  }
  return out;
};
