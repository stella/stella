// Generated from parser-entries/*.json by scripts/generate-parser-registry.ts.
import type { ParserVersionScopes } from "./parser-reparse-scopes";

export const ADAPTER_KEYS = {
  AT_ASYLGH: "at-asylgh",

  AT_BKS: "at-bks",

  AT_BVWG: "at-bvwg",

  AT_COURTS: "at-courts",

  AT_FINDOK: "at-findok",

  AT_LVWG: "at-lvwg",

  AT_UBAS: "at-ubas",

  AT_UMSE: "at-umse",

  AT_UVS: "at-uvs",

  AT_VERG: "at-verg",

  AT_VFGH: "at-vfgh",

  AT_VWGH: "at-vwgh",

  BR_TJDFT: "br-tjdft",

  BR_TST: "br-tst",

  COE_ECHR: "coe-echr",

  CZ_ISIR: "cz-isir",

  CZ_NS_SBIRKA: "cz-ns-sbirka",

  CZ_NS: "cz-ns",

  CZ_NSS: "cz-nss",

  CZ_REGIONAL: "cz-regional",

  CZ_UOHS: "cz-uohs",

  CZ_US: "cz-us",

  ES_TC_BOE: "es-tc-boe",

  EU_ECJ: "eu-ecj",

  HU_BHGY: "hu-bhgy",

  IT_CONSTITUTIONAL: "it-constitutional",

  PL_COURTS: "pl-courts",

  PL_KIO: "pl-kio",

  PL_KIS: "pl-kis",

  PL_NCOURT: "pl-ncourt",

  PL_NSA: "pl-nsa",

  PL_SN: "pl-sn",

  PL_TK: "pl-tk",

  PL_UODO: "pl-uodo",

  PL_UOKIK: "pl-uokik",

  SK_COURTS: "sk-courts",

  SK_US: "sk-us",

  UK_FCL: "uk-fcl",
} as const;
export const IMPORT_SOURCE_KEYS = {
  SK_NSS_INDEX: "sk-nss-index",

  SK_NSS_SENTENCES: "sk-nss-sentences",

  COURTLISTENER: "us-courtlistener",
} as const;
export const PARSER_VERSIONS = {
  [ADAPTER_KEYS.AT_ASYLGH]: 17,

  [ADAPTER_KEYS.AT_BKS]: 17,

  [ADAPTER_KEYS.AT_BVWG]: 17,

  [ADAPTER_KEYS.AT_COURTS]: 17,

  [ADAPTER_KEYS.AT_FINDOK]: 20,

  [ADAPTER_KEYS.AT_LVWG]: 17,

  [ADAPTER_KEYS.AT_UBAS]: 17,

  [ADAPTER_KEYS.AT_UMSE]: 17,

  [ADAPTER_KEYS.AT_UVS]: 17,

  [ADAPTER_KEYS.AT_VERG]: 17,

  [ADAPTER_KEYS.AT_VFGH]: 17,

  [ADAPTER_KEYS.AT_VWGH]: 17,

  [ADAPTER_KEYS.BR_TJDFT]: 5,

  [ADAPTER_KEYS.BR_TST]: 3,

  [ADAPTER_KEYS.COE_ECHR]: 2,

  [ADAPTER_KEYS.CZ_ISIR]: 15,

  [ADAPTER_KEYS.CZ_NS_SBIRKA]: 7,

  [ADAPTER_KEYS.CZ_NS]: 42,

  [ADAPTER_KEYS.CZ_NSS]: 59,

  [ADAPTER_KEYS.CZ_REGIONAL]: 34,

  [ADAPTER_KEYS.CZ_UOHS]: 42,

  [ADAPTER_KEYS.CZ_US]: 53,

  [ADAPTER_KEYS.ES_TC_BOE]: 2,

  [ADAPTER_KEYS.EU_ECJ]: 43,

  [ADAPTER_KEYS.HU_BHGY]: 42,

  [ADAPTER_KEYS.IT_CONSTITUTIONAL]: 3,

  [ADAPTER_KEYS.PL_COURTS]: 46,

  [ADAPTER_KEYS.PL_KIO]: 38,

  [ADAPTER_KEYS.PL_KIS]: 56,

  [ADAPTER_KEYS.PL_NCOURT]: 42,

  [ADAPTER_KEYS.PL_NSA]: 13,

  [ADAPTER_KEYS.PL_SN]: 48,

  [ADAPTER_KEYS.PL_TK]: 16,

  [ADAPTER_KEYS.PL_UODO]: 26,

  [ADAPTER_KEYS.PL_UOKIK]: 55,

  [ADAPTER_KEYS.SK_COURTS]: 49,

  [ADAPTER_KEYS.SK_US]: 34,

  [ADAPTER_KEYS.UK_FCL]: 9,
} as const satisfies Record<AdapterKey, number>;
export const SOURCE_FINGERPRINT_VERSIONS = {
  [ADAPTER_KEYS.AT_ASYLGH]: 0,

  [ADAPTER_KEYS.AT_BKS]: 0,

  [ADAPTER_KEYS.AT_BVWG]: 0,

  [ADAPTER_KEYS.AT_COURTS]: 0,

  [ADAPTER_KEYS.AT_FINDOK]: 0,

  [ADAPTER_KEYS.AT_LVWG]: 0,

  [ADAPTER_KEYS.AT_UBAS]: 0,

  [ADAPTER_KEYS.AT_UMSE]: 0,

  [ADAPTER_KEYS.AT_UVS]: 0,

  [ADAPTER_KEYS.AT_VERG]: 0,

  [ADAPTER_KEYS.AT_VFGH]: 0,

  [ADAPTER_KEYS.AT_VWGH]: 0,

  [ADAPTER_KEYS.BR_TJDFT]: 0,

  [ADAPTER_KEYS.BR_TST]: 0,

  [ADAPTER_KEYS.COE_ECHR]: 0,

  [ADAPTER_KEYS.CZ_ISIR]: 0,

  [ADAPTER_KEYS.CZ_NS_SBIRKA]: 0,

  [ADAPTER_KEYS.CZ_NS]: 0,

  [ADAPTER_KEYS.CZ_NSS]: 0,

  [ADAPTER_KEYS.CZ_REGIONAL]: 0,

  [ADAPTER_KEYS.CZ_UOHS]: 0,

  [ADAPTER_KEYS.CZ_US]: 0,

  [ADAPTER_KEYS.ES_TC_BOE]: 0,

  [ADAPTER_KEYS.EU_ECJ]: 0,

  [ADAPTER_KEYS.HU_BHGY]: 0,

  [ADAPTER_KEYS.IT_CONSTITUTIONAL]: 0,

  [ADAPTER_KEYS.PL_COURTS]: 0,

  [ADAPTER_KEYS.PL_KIO]: 0,

  [ADAPTER_KEYS.PL_KIS]: 0,

  [ADAPTER_KEYS.PL_NCOURT]: 0,

  [ADAPTER_KEYS.PL_NSA]: 0,

  [ADAPTER_KEYS.PL_SN]: 0,

  [ADAPTER_KEYS.PL_TK]: 0,

  [ADAPTER_KEYS.PL_UODO]: 0,

  [ADAPTER_KEYS.PL_UOKIK]: 0,

  [ADAPTER_KEYS.SK_COURTS]: 0,

  [IMPORT_SOURCE_KEYS.SK_NSS_INDEX]: 0,

  [IMPORT_SOURCE_KEYS.SK_NSS_SENTENCES]: 0,

  [ADAPTER_KEYS.SK_US]: 0,

  [ADAPTER_KEYS.UK_FCL]: 0,

  [IMPORT_SOURCE_KEYS.COURTLISTENER]: 0,
} as const satisfies Record<AdapterKey | ImportSourceKey, number>;
export const PARSER_VERSION_SCOPES = {
  [ADAPTER_KEYS.AT_ASYLGH]: { version: PARSER_VERSIONS[ADAPTER_KEYS.AT_ASYLGH], scope: {"type":"all","reason":"Report detail identity differences without refusing."} },

  [ADAPTER_KEYS.AT_BKS]: { version: PARSER_VERSIONS[ADAPTER_KEYS.AT_BKS], scope: {"type":"all","reason":"Report detail identity differences without refusing."} },

  [ADAPTER_KEYS.AT_BVWG]: { version: PARSER_VERSIONS[ADAPTER_KEYS.AT_BVWG], scope: {"type":"all","reason":"Report detail identity differences without refusing."} },

  [ADAPTER_KEYS.AT_COURTS]: { version: PARSER_VERSIONS[ADAPTER_KEYS.AT_COURTS], scope: {"type":"all","reason":"Verify RIS detail XML identity and document kind against the listing before attaching text; archive fetched parts on refusal."} },

  [ADAPTER_KEYS.AT_FINDOK]: { version: PARSER_VERSIONS[ADAPTER_KEYS.AT_FINDOK], scope: {"type":"all","reason":"Verify every Grundk group and ECLI within each Findok segment against the manifest before attaching text or fiscal metadata."} },

  [ADAPTER_KEYS.AT_LVWG]: { version: PARSER_VERSIONS[ADAPTER_KEYS.AT_LVWG], scope: {"type":"all","reason":"Report detail identity differences without refusing."} },

  [ADAPTER_KEYS.AT_UBAS]: { version: PARSER_VERSIONS[ADAPTER_KEYS.AT_UBAS], scope: {"type":"all","reason":"Verify RIS detail XML identity and document kind against the listing before attaching text; archive fetched parts on refusal."} },

  [ADAPTER_KEYS.AT_UMSE]: { version: PARSER_VERSIONS[ADAPTER_KEYS.AT_UMSE], scope: {"type":"all","reason":"Verify RIS detail XML identity and document kind against the listing before attaching text; archive fetched parts on refusal."} },

  [ADAPTER_KEYS.AT_UVS]: { version: PARSER_VERSIONS[ADAPTER_KEYS.AT_UVS], scope: {"type":"all","reason":"Report detail identity differences without refusing."} },

  [ADAPTER_KEYS.AT_VERG]: { version: PARSER_VERSIONS[ADAPTER_KEYS.AT_VERG], scope: {"type":"all","reason":"Report detail identity differences without refusing."} },

  [ADAPTER_KEYS.AT_VFGH]: { version: PARSER_VERSIONS[ADAPTER_KEYS.AT_VFGH], scope: {"type":"all","reason":"Verify RIS detail XML identity and document kind against the listing before attaching text; archive fetched parts on refusal."} },

  [ADAPTER_KEYS.AT_VWGH]: { version: PARSER_VERSIONS[ADAPTER_KEYS.AT_VWGH], scope: {"type":"all","reason":"Verify RIS detail XML identity and document kind against the listing before attaching text; archive fetched parts on refusal."} },

  [ADAPTER_KEYS.BR_TJDFT]: { version: PARSER_VERSIONS[ADAPTER_KEYS.BR_TJDFT], scope: {"type":"all","reason":"Read letter-spaced words from the original gaps and word boundaries. Stored rows do not identify which passages contain this typography. A short word spaced beside other spaced words is read as one word."} },

  [ADAPTER_KEYS.BR_TST]: { version: PARSER_VERSIONS[ADAPTER_KEYS.BR_TST], scope: {"type":"all","reason":"Re-derive stored citations with rule kinds, polarity evidence windows and cited parts; the canonical AST and publisher metadata do not change."} },

  [ADAPTER_KEYS.COE_ECHR]: { version: PARSER_VERSIONS[ADAPTER_KEYS.COE_ECHR], scope: {"type":"all","reason":"Derive the complete decision from HUDOC listing metadata and the publisher's Word document."} },

  [ADAPTER_KEYS.CZ_ISIR]: { version: PARSER_VERSIONS[ADAPTER_KEYS.CZ_ISIR], scope: {"type":"all","reason":"Darkline 1.9.17 changes PDF text extraction, including displayed soft hyphens. Stored decisions do not identify pages that use these glyphs."} },

  [ADAPTER_KEYS.CZ_NS_SBIRKA]: { version: PARSER_VERSIONS[ADAPTER_KEYS.CZ_NS_SBIRKA], scope: {"type":"all","reason":"Split non-heading body paragraphs at <br>, descend into block-wrapping inline tags, read standalone Z odůvodnění:/Z odôvodnenia: lines as section headings, and emit HTML tables as TableBlock."} },

  [ADAPTER_KEYS.CZ_NS]: { version: PARSER_VERSIONS[ADAPTER_KEYS.CZ_NS], scope: {"type":"all","reason":"Read the presiding judge only from a signature line, not from a sentence that names another judge as presiding a senate."} },

  [ADAPTER_KEYS.CZ_NSS]: { version: PARSER_VERSIONS[ADAPTER_KEYS.CZ_NSS], scope: {"type":"all","reason":"Darkline 1.9.17 changes PDF text extraction, including displayed soft hyphens. Stored decisions do not identify pages that use these glyphs."} },

  [ADAPTER_KEYS.CZ_REGIONAL]: { version: PARSER_VERSIONS[ADAPTER_KEYS.CZ_REGIONAL], scope: {"type":"all","reason":"Recognize multiword, hyphenated, and numbered-district Czech cities in the shared closing-line grammar; signature roles are recomputed from stored raw and have no separate feature storage. A section's text field, read only when the section has no structured spans, is read as the HTML fragment it is: its tags leave and its references are decoded once; the AST has no separate feature storage. Retain procedural relationships in metadata outside publisher citation recall."} },

  [ADAPTER_KEYS.CZ_UOHS]: { version: PARSER_VERSIONS[ADAPTER_KEYS.CZ_UOHS], scope: {"type":"all","reason":"Darkline 1.9.17 changes PDF text extraction, including displayed soft hyphens. Stored decisions do not identify pages that use these glyphs."} },

  [ADAPTER_KEYS.CZ_US]: { version: PARSER_VERSIONS[ADAPTER_KEYS.CZ_US], scope: {"type":"all","reason":"A printed line that breaks a sentence listing cited points (\"písm. e), i), l),\" / \"m) a n)\") no longer opens a paragraph at the next line's label when the line above ran to the margin; only block boundaries in block text change and they have no feature storage of their own."} },

  [ADAPTER_KEYS.ES_TC_BOE]: { version: PARSER_VERSIONS[ADAPTER_KEYS.ES_TC_BOE], scope: {"type":"all","reason":"Support abbreviated and bare-number titles and robots-withheld BOE listings."} },

  [ADAPTER_KEYS.EU_ECJ]: { version: PARSER_VERSIONS[ADAPTER_KEYS.EU_ECJ], scope: {"type":"all","reason":"Require word evidence before single letters print as one word, so party initials and lettered points stay apart. The raised version marks newly read decisions and does not repair stored text; stored decisions do not index which passages use this spacing. A short word spaced beside other spaced words is read as one word."} },

  [ADAPTER_KEYS.HU_BHGY]: { version: PARSER_VERSIONS[ADAPTER_KEYS.HU_BHGY], scope: {"type":"all","reason":"Require word evidence for uniformly spaced letters in projected block text. Stored decisions do not index which passages use this spacing. A short word spaced beside other spaced words is read as one word."} },

  [ADAPTER_KEYS.IT_CONSTITUTIONAL]: { version: PARSER_VERSIONS[ADAPTER_KEYS.IT_CONSTITUTIONAL], scope: {"type":"all","reason":"Read Italian constitutional decisions and their separately identified headnotes from annual XML archives."} },

  [ADAPTER_KEYS.PL_COURTS]: { version: PARSER_VERSIONS[ADAPTER_KEYS.PL_COURTS], scope: {"type":"all","reason":"Read letter-spaced words from the original gaps and word boundaries. Stored rows do not identify which passages contain this typography. A short word spaced beside other spaced words is read as one word."} },

  [ADAPTER_KEYS.PL_KIO]: { version: PARSER_VERSIONS[ADAPTER_KEYS.PL_KIO], scope: {"type":"all","reason":"A printed line that breaks a sentence listing cited points (\"písm. e), i), l),\" / \"m) a n)\") no longer opens a paragraph at the next line's label when the line above ran to the margin; only block boundaries in block text change and they have no feature storage of their own."} },

  [ADAPTER_KEYS.PL_KIS]: { version: PARSER_VERSIONS[ADAPTER_KEYS.PL_KIS], scope: {"type":"all","reason":"Read letter-spaced words from the original gaps and word boundaries. Stored rows do not identify which passages contain this typography. A short word spaced beside other spaced words is read as one word."} },

  [ADAPTER_KEYS.PL_NCOURT]: { version: PARSER_VERSIONS[ADAPTER_KEYS.PL_NCOURT], scope: {"type":"all","reason":"Retain the publisher's excluded fields in the stored record instead of naming them as exclusions. Re-derive stored citations with rule kinds, polarity evidence windows and cited parts; the canonical AST and publisher metadata do not change."} },

  [ADAPTER_KEYS.PL_NSA]: { version: PARSER_VERSIONS[ADAPTER_KEYS.PL_NSA], scope: {"type":"all","reason":"Classify the thesis heading as publisher head matter when rebuilding the stored dataset sections; AST roles have no separate feature storage. Read letter-spaced emphasis through the one shared reading, once a paragraph's lines are joined: a short spaced word in a text that spaces words, a row of one-letter words no sentence writes, and uneven chunks the document prints nowhere else read as the words they spell; only whitespace in block text changes and it has no feature storage of its own. Re-derive stored citations with rule kinds, polarity evidence windows and cited parts; the canonical AST and publisher metadata do not change."} },

  [ADAPTER_KEYS.PL_SN]: { version: PARSER_VERSIONS[ADAPTER_KEYS.PL_SN], scope: {"type":"all","reason":"Darkline 1.9.17 changes PDF text extraction, including displayed soft hyphens. Stored decisions do not identify pages that use these glyphs."} },

  [ADAPTER_KEYS.PL_TK]: { version: PARSER_VERSIONS[ADAPTER_KEYS.PL_TK], scope: {"type":"all","reason":"Read the publisher-marked operative formula as a heading and standalone recorded votes as closing text. Only the Tribunal source needs replay."} },

  [ADAPTER_KEYS.PL_UODO]: { version: PARSER_VERSIONS[ADAPTER_KEYS.PL_UODO], scope: {"type":"all","reason":"Require word evidence before single letters print as one word, so party initials and lettered points stay apart. The raised version marks newly read decisions and does not repair stored text; stored decisions do not index which passages use this spacing. A short word spaced beside other spaced words is read as one word."} },

  [ADAPTER_KEYS.PL_UOKIK]: { version: PARSER_VERSIONS[ADAPTER_KEYS.PL_UOKIK], scope: {"type":"all","reason":"Darkline 1.9.17 changes PDF text extraction, including displayed soft hyphens. Stored decisions do not identify pages that use these glyphs."} },

  [ADAPTER_KEYS.SK_COURTS]: { version: PARSER_VERSIONS[ADAPTER_KEYS.SK_COURTS], scope: {"type":"all","reason":"Read wide gaps between letter-spaced words before normalizing PDF whitespace. Stored decisions do not index which pages use this spacing. A short word spaced beside other spaced words is read as one word."} },

  [ADAPTER_KEYS.SK_US]: { version: PARSER_VERSIONS[ADAPTER_KEYS.SK_US], scope: {"type":"all","reason":"Read letter-spaced words from the original gaps and word boundaries. Stored rows do not identify which passages contain this typography. A short word spaced beside other spaced words is read as one word."} },

  [ADAPTER_KEYS.UK_FCL]: { version: PARSER_VERSIONS[ADAPTER_KEYS.UK_FCL], scope: {"type":"all","reason":"Keep LegalDocML authorialNote footnotes attached to their host paragraphs with superscript note links and typed footnote blocks instead of splitting host paragraphs; AST blocks have no separate feature storage."} },
} as const satisfies ParserVersionScopes<typeof PARSER_VERSIONS>;
export type AdapterKey = (typeof ADAPTER_KEYS)[keyof typeof ADAPTER_KEYS];
export type ImportSourceKey = (typeof IMPORT_SOURCE_KEYS)[keyof typeof IMPORT_SOURCE_KEYS];
