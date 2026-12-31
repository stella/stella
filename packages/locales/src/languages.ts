// Expo's Node config loader reads this subpath directly from TypeScript.
import { LANGUAGE_CODES } from "./language-codes.ts";
import type { LanguageCode } from "./language-codes.ts";

export { isLanguageCode, UI_LOCALES } from "./language-codes.ts";
export type {
  LanguageCode,
  UiLanguageCode,
  UiLocale,
} from "./language-codes.ts";

export type Language = {
  /** ISO 639-1 alpha-2 base code. */
  readonly code: string;
  /** Name in English. */
  readonly englishName: string;
  /** Native name (autonym). */
  readonly endonym: string;
  /** True for the languages the app ships UI translations for. */
  readonly uiAvailable: boolean;
  /** The i18n message-file tag, present only when `uiAvailable`. Equals
   *  `code` except for Portuguese, where it is the regional tag `pt-BR`. */
  readonly uiLocale?: string;
};

const names = {
  aa: { englishName: "Afar", endonym: "Afar" },
  ab: { englishName: "Abkhazian", endonym: "Аҧсуа" },
  af: { englishName: "Afrikaans", endonym: "Afrikaans" },
  ak: { englishName: "Akan", endonym: "Akan" },
  am: { englishName: "Amharic", endonym: "አማርኛ" },
  ar: { englishName: "Arabic", endonym: "العربية" },
  an: { englishName: "Aragonese", endonym: "Aragonés" },
  as: { englishName: "Assamese", endonym: "অসমীয়া" },
  av: { englishName: "Avaric", endonym: "Авар" },
  ae: { englishName: "Avestan", endonym: "Avesta" },
  ay: { englishName: "Aymara", endonym: "Aymar aru" },
  az: { englishName: "Azerbaijani", endonym: "Azərbaycan dili" },
  ba: { englishName: "Bashkir", endonym: "Башҡорт теле" },
  bm: { englishName: "Bambara", endonym: "Bamanankan" },
  be: { englishName: "Belarusian", endonym: "Беларуская" },
  bn: { englishName: "Bengali", endonym: "বাংলা" },
  bi: { englishName: "Bislama", endonym: "Bislama" },
  bo: { englishName: "Tibetan", endonym: "བོད་ཡིག" },
  bs: { englishName: "Bosnian", endonym: "Bosanski" },
  br: { englishName: "Breton", endonym: "Brezhoneg" },
  bg: { englishName: "Bulgarian", endonym: "Български" },
  ca: { englishName: "Catalan", endonym: "Català" },
  cs: { englishName: "Czech", endonym: "Čeština" },
  ch: { englishName: "Chamorro", endonym: "Chamoru" },
  ce: { englishName: "Chechen", endonym: "Нохчийн мотт" },
  cu: { englishName: "Church Slavic", endonym: "Словѣ́ньскъ" },
  cv: { englishName: "Chuvash", endonym: "Чӑваш чӗлхи" },
  kw: { englishName: "Cornish", endonym: "Kernewek" },
  co: { englishName: "Corsican", endonym: "Corsu" },
  cr: { englishName: "Cree", endonym: "ᓀᐦᐃᔭᐍᐏᐣ" },
  cy: { englishName: "Welsh", endonym: "Cymraeg" },
  da: { englishName: "Danish", endonym: "Dansk" },
  de: { englishName: "German", endonym: "Deutsch" },
  dv: { englishName: "Divehi", endonym: "ދިވެހި" },
  dz: { englishName: "Dzongkha", endonym: "རྫོང་ཁ" },
  el: { englishName: "Greek", endonym: "Ελληνικά" },
  en: { englishName: "English", endonym: "English" },
  eo: { englishName: "Esperanto", endonym: "Esperanto" },
  et: { englishName: "Estonian", endonym: "Eesti" },
  eu: { englishName: "Basque", endonym: "Euskara" },
  ee: { englishName: "Ewe", endonym: "Eʋegbe" },
  fo: { englishName: "Faroese", endonym: "Føroyskt" },
  fa: { englishName: "Persian", endonym: "فارسی" },
  fj: { englishName: "Fijian", endonym: "Vakaviti" },
  fi: { englishName: "Finnish", endonym: "Suomi" },
  fr: { englishName: "French", endonym: "Français" },
  fy: { englishName: "Western Frisian", endonym: "Frysk" },
  ff: { englishName: "Fulah", endonym: "Fulfulde" },
  gd: { englishName: "Gaelic", endonym: "Gàidhlig" },
  ga: { englishName: "Irish", endonym: "Gaeilge" },
  gl: { englishName: "Galician", endonym: "Galego" },
  gv: { englishName: "Manx", endonym: "Gaelg" },
  gn: { englishName: "Guarani", endonym: "Avañe'ẽ" },
  gu: { englishName: "Gujarati", endonym: "ગુજરાતી" },
  ht: { englishName: "Haitian", endonym: "Kreyòl ayisyen" },
  ha: { englishName: "Hausa", endonym: "Hausa" },
  he: { englishName: "Hebrew", endonym: "עברית" },
  hz: { englishName: "Herero", endonym: "Otjiherero" },
  hi: { englishName: "Hindi", endonym: "हिन्दी" },
  ho: { englishName: "Hiri Motu", endonym: "Hiri Motu" },
  hr: { englishName: "Croatian", endonym: "Hrvatski" },
  hu: { englishName: "Hungarian", endonym: "Magyar" },
  hy: { englishName: "Armenian", endonym: "Հայերեն" },
  ig: { englishName: "Igbo", endonym: "Igbo" },
  io: { englishName: "Ido", endonym: "Ido" },
  ii: { englishName: "Sichuan Yi", endonym: "ꆈꌠꉙ" },
  iu: { englishName: "Inuktitut", endonym: "ᐃᓄᒃᑎᑐᑦ" },
  ie: { englishName: "Interlingue", endonym: "Interlingue" },
  ia: { englishName: "Interlingua", endonym: "Interlingua" },
  id: { englishName: "Indonesian", endonym: "Bahasa Indonesia" },
  ik: { englishName: "Inupiaq", endonym: "Iñupiaq" },
  is: { englishName: "Icelandic", endonym: "Íslenska" },
  it: { englishName: "Italian", endonym: "Italiano" },
  jv: { englishName: "Javanese", endonym: "Basa Jawa" },
  ja: { englishName: "Japanese", endonym: "日本語" },
  kl: { englishName: "Kalaallisut", endonym: "Kalaallisut" },
  kn: { englishName: "Kannada", endonym: "ಕನ್ನಡ" },
  ks: { englishName: "Kashmiri", endonym: "कॉशुर" },
  ka: { englishName: "Georgian", endonym: "ქართული" },
  kr: { englishName: "Kanuri", endonym: "Kanuri" },
  kk: { englishName: "Kazakh", endonym: "Қазақ тілі" },
  km: { englishName: "Central Khmer", endonym: "ខ្មែរ" },
  ki: { englishName: "Kikuyu", endonym: "Gĩkũyũ" },
  rw: { englishName: "Kinyarwanda", endonym: "Ikinyarwanda" },
  ky: { englishName: "Kirghiz", endonym: "Кыргызча" },
  kv: { englishName: "Komi", endonym: "Коми кыв" },
  kg: { englishName: "Kongo", endonym: "Kikongo" },
  ko: { englishName: "Korean", endonym: "한국어" },
  kj: { englishName: "Kuanyama", endonym: "Kuanyama" },
  ku: { englishName: "Kurdish", endonym: "Kurdî" },
  lo: { englishName: "Lao", endonym: "ລາວ" },
  la: { englishName: "Latin", endonym: "Latina" },
  lv: { englishName: "Latvian", endonym: "Latviešu" },
  li: { englishName: "Limburgan", endonym: "Limburgs" },
  ln: { englishName: "Lingala", endonym: "Lingála" },
  lt: { englishName: "Lithuanian", endonym: "Lietuvių" },
  lb: { englishName: "Luxembourgish", endonym: "Lëtzebuergesch" },
  lu: { englishName: "Luba-Katanga", endonym: "Tshiluba" },
  lg: { englishName: "Ganda", endonym: "Luganda" },
  mh: { englishName: "Marshallese", endonym: "Kajin M̧ajeļ" },
  ml: { englishName: "Malayalam", endonym: "മലയാളം" },
  mr: { englishName: "Marathi", endonym: "मराठी" },
  mk: { englishName: "Macedonian", endonym: "Македонски" },
  mg: { englishName: "Malagasy", endonym: "Malagasy" },
  mt: { englishName: "Maltese", endonym: "Malti" },
  mn: { englishName: "Mongolian", endonym: "Монгол" },
  mi: { englishName: "Maori", endonym: "Te Reo Māori" },
  ms: { englishName: "Malay", endonym: "Bahasa Melayu" },
  my: { englishName: "Burmese", endonym: "မြန်မာစာ" },
  na: { englishName: "Nauru", endonym: "Dorerin Naoero" },
  nv: { englishName: "Navajo", endonym: "Diné bizaad" },
  nr: { englishName: "South Ndebele", endonym: "isiNdebele" },
  nd: { englishName: "North Ndebele", endonym: "isiNdebele" },
  ng: { englishName: "Ndonga", endonym: "Owambo" },
  ne: { englishName: "Nepali", endonym: "नेपाली" },
  nl: { englishName: "Dutch", endonym: "Nederlands" },
  nn: { englishName: "Norwegian Nynorsk", endonym: "Nynorsk" },
  nb: { englishName: "Norwegian Bokmål", endonym: "Bokmål" },
  no: { englishName: "Norwegian", endonym: "Norsk" },
  ny: { englishName: "Chichewa", endonym: "Chichewa" },
  oc: { englishName: "Occitan", endonym: "Occitan" },
  oj: { englishName: "Ojibwa", endonym: "ᐊᓂᔑᓈᐯᒧᐎᓐ" },
  or: { englishName: "Oriya", endonym: "ଓଡ଼ିଆ" },
  om: { englishName: "Oromo", endonym: "Afaan Oromoo" },
  os: { englishName: "Ossetian", endonym: "Ирон" },
  pa: { englishName: "Panjabi", endonym: "ਪੰਜਾਬੀ" },
  pi: { englishName: "Pali", endonym: "पालि" },
  pl: { englishName: "Polish", endonym: "Polski" },
  pt: { englishName: "Portuguese", endonym: "Português" },
  ps: { englishName: "Pushto", endonym: "پښتو" },
  qu: { englishName: "Quechua", endonym: "Runa Simi" },
  rm: { englishName: "Romansh", endonym: "Rumantsch" },
  ro: { englishName: "Romanian", endonym: "Română" },
  rn: { englishName: "Rundi", endonym: "Ikirundi" },
  ru: { englishName: "Russian", endonym: "Русский" },
  sg: { englishName: "Sango", endonym: "Sängö" },
  sa: { englishName: "Sanskrit", endonym: "संस्कृतम्" },
  si: { englishName: "Sinhala", endonym: "සිංහල" },
  sk: { englishName: "Slovak", endonym: "Slovenčina" },
  sl: { englishName: "Slovenian", endonym: "Slovenščina" },
  se: { englishName: "Northern Sami", endonym: "Davvisámegiella" },
  sm: { englishName: "Samoan", endonym: "Gagana Samoa" },
  sn: { englishName: "Shona", endonym: "ChiShona" },
  sd: { englishName: "Sindhi", endonym: "سنڌي" },
  so: { englishName: "Somali", endonym: "Soomaali" },
  st: { englishName: "Southern Sotho", endonym: "Sesotho" },
  es: { englishName: "Spanish", endonym: "Español" },
  sq: { englishName: "Albanian", endonym: "Shqip" },
  sc: { englishName: "Sardinian", endonym: "Sardu" },
  sr: { englishName: "Serbian", endonym: "Српски" },
  ss: { englishName: "Swati", endonym: "SiSwati" },
  su: { englishName: "Sundanese", endonym: "Basa Sunda" },
  sw: { englishName: "Swahili", endonym: "Kiswahili" },
  sv: { englishName: "Swedish", endonym: "Svenska" },
  ty: { englishName: "Tahitian", endonym: "Reo Tahiti" },
  ta: { englishName: "Tamil", endonym: "தமிழ்" },
  tt: { englishName: "Tatar", endonym: "Татар теле" },
  te: { englishName: "Telugu", endonym: "తెలుగు" },
  tg: { englishName: "Tajik", endonym: "Тоҷикӣ" },
  tl: { englishName: "Tagalog", endonym: "Tagalog" },
  th: { englishName: "Thai", endonym: "ไทย" },
  ti: { englishName: "Tigrinya", endonym: "ትግርኛ" },
  to: { englishName: "Tonga", endonym: "Lea faka-Tonga" },
  tn: { englishName: "Tswana", endonym: "Setswana" },
  ts: { englishName: "Tsonga", endonym: "Xitsonga" },
  tk: { englishName: "Turkmen", endonym: "Türkmen" },
  tr: { englishName: "Turkish", endonym: "Türkçe" },
  tw: { englishName: "Twi", endonym: "Twi" },
  ug: { englishName: "Uighur", endonym: "ئۇيغۇرچە" },
  uk: { englishName: "Ukrainian", endonym: "Українська" },
  ur: { englishName: "Urdu", endonym: "اردو" },
  uz: { englishName: "Uzbek", endonym: "Oʻzbek" },
  ve: { englishName: "Venda", endonym: "Tshivenḓa" },
  vi: { englishName: "Vietnamese", endonym: "Tiếng Việt" },
  vo: { englishName: "Volapük", endonym: "Volapük" },
  wa: { englishName: "Walloon", endonym: "Walon" },
  wo: { englishName: "Wolof", endonym: "Wolof" },
  xh: { englishName: "Xhosa", endonym: "isiXhosa" },
  yi: { englishName: "Yiddish", endonym: "ייִדיש" },
  yo: { englishName: "Yoruba", endonym: "Yorùbá" },
  za: { englishName: "Zhuang", endonym: "Saɯ cueŋƅ" },
  zh: { englishName: "Chinese", endonym: "中文" },
  zu: { englishName: "Zulu", endonym: "isiZulu" },
} as const;

// Keep the literal declaration above for isolated declaration emit. The
// runtime lookup checks both missing and extra keys without widening it.
type LanguageNames = Record<
  LanguageCode,
  Pick<Language, "englishName" | "endonym">
>;
const byCode: LanguageNames &
  Record<Exclude<keyof typeof names, LanguageCode>, never> = names;

type Named<Entry> = Entry extends readonly [
  infer Code extends LanguageCode,
  ...infer Tag,
]
  ? { readonly code: Code } & (typeof names)[Code] &
      (Tag extends [infer Locale extends string]
        ? { readonly uiAvailable: true; readonly uiLocale: Locale }
        : { readonly uiAvailable: false })
  : never;

type NamedLanguages<T extends readonly unknown[]> = {
  [K in keyof T]: Named<T[K]>;
};

// Array.map preserves tuple order and length, but its return type loses both.
function withNames(): NamedLanguages<typeof LANGUAGE_CODES>;
function withNames(): readonly Language[] {
  return LANGUAGE_CODES.map(([code, uiLocale]) =>
    uiLocale === undefined
      ? { code, ...byCode[code], uiAvailable: false }
      : { code, ...byCode[code], uiAvailable: true, uiLocale },
  );
}

export const LANGUAGES: NamedLanguages<typeof LANGUAGE_CODES> = withNames();
export type LanguageEntry = (typeof LANGUAGES)[number];

type UiLanguageEntry = Extract<LanguageEntry, { uiAvailable: true }>;
export const UI_LANGUAGES: readonly UiLanguageEntry[] = LANGUAGES.filter(
  (language): language is UiLanguageEntry => language.uiAvailable,
);
