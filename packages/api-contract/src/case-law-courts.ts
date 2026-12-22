// parser-output-unchanged: [case-law-citations] Only the Spanish ECLI court registry gains a name.
// parser-output-unchanged: Only the Spanish ECLI court registry gains a name.
// parser-output-unchanged: [case-law-citations] Italian source registration adds no citation patterns or changes to existing court and docket keys.
// parser-output-unchanged: The IT:COST entry is isolated to Italian ECLIs and preserves existing court records.
// parser-output-unchanged: The CE ECLI court entry leaves all existing court tables unchanged.
// parser-output-unchanged: Citation registries add short codes; existing ingestion court definitions and the derived ECLI court names are unchanged.
/** Court names and citation short codes, shared by ingestion and readers. */
export type RegisteredCourt = {
  name: string;
  shortCode: string;
  citationAliases?: readonly string[];
};

export const CZ_ECLI_COURT_REGISTRY = {
  KSBR: {
    name: "Krajský soud v Brně",
    shortCode: "KS",
    citationAliases: ["KS Brno", "Krajského soudu v Brně", "KS v Brně"],
  },
  KSBRZL: {
    name: "Krajský soud v Brně – pobočka ve Zlíně",
    shortCode: "KS",
    citationAliases: [
      "Krajského soudu v Brně – pobočky ve Zlíně",
      "KS v Brně – pobočka ve Zlíně",
    ],
  },
  KSCB: {
    name: "Krajský soud v Českých Budějovicích",
    shortCode: "KS",
    citationAliases: [
      "KS České Budějovice",
      "Krajského soudu v Českých Budějovicích",
      "KS v Českých Budějovicích",
    ],
  },
  KSCBTA: {
    name: "Krajský soud v Českých Budějovicích – pobočka v Táboře",
    shortCode: "KS",
    citationAliases: [
      "Krajského soudu v Českých Budějovicích – pobočky v Táboře",
      "KS v Českých Budějovicích – pobočka v Táboře",
    ],
  },
  KSHK: {
    name: "Krajský soud v Hradci Králové",
    shortCode: "KS",
    citationAliases: [
      "KS Hradec Králové",
      "Krajského soudu v Hradci Králové",
      "KS v Hradci Králové",
    ],
  },
  KSHKPA: {
    name: "Krajský soud v Hradci Králové – pobočka v Pardubicích",
    shortCode: "KS",
    citationAliases: [
      "Krajského soudu v Hradci Králové – pobočky v Pardubicích",
      "KS v Hradci Králové – pobočka v Pardubicích",
    ],
  },
  KSOS: {
    name: "Krajský soud v Ostravě",
    shortCode: "KS",
    citationAliases: [
      "KS Ostrava",
      "Krajského soudu v Ostravě",
      "KS v Ostravě",
    ],
  },
  KSOSOL: {
    name: "Krajský soud v Ostravě – pobočka v Olomouci",
    shortCode: "KS",
    citationAliases: [
      "Krajského soudu v Ostravě – pobočky v Olomouci",
      "KS v Ostravě – pobočka v Olomouci",
    ],
  },
  KSPH: {
    name: "Krajský soud v Praze",
    shortCode: "KS",
    citationAliases: ["KS Praha", "Krajského soudu v Praze", "KS v Praze"],
  },
  KSPL: {
    name: "Krajský soud v Plzni",
    shortCode: "KS",
    citationAliases: ["KS Plzeň", "Krajského soudu v Plzni", "KS v Plzni"],
  },
  KSUL: {
    name: "Krajský soud v Ústí nad Labem",
    shortCode: "KS",
    citationAliases: [
      "KS Ústí nad Labem",
      "Krajského soudu v Ústí nad Labem",
      "KS v Ústí nad Labem",
    ],
  },
  KSULLI: {
    name: "Krajský soud v Ústí nad Labem – pobočka v Liberci",
    shortCode: "KS",
    citationAliases: [
      "Krajského soudu v Ústí nad Labem – pobočky v Liberci",
      "KS v Ústí nad Labem – pobočka v Liberci",
    ],
  },
  MSBR: {
    name: "Městský soud v Brně",
    shortCode: "MS",
    citationAliases: ["Městského soudu v Brně", "MS v Brně"],
  },
  MSPH: {
    name: "Městský soud v Praze",
    shortCode: "MS",
    citationAliases: ["MS Praha", "Městského soudu v Praze", "MS v Praze"],
  },
  NS: {
    name: "Nejvyšší soud",
    shortCode: "NS",
    citationAliases: ["Nejvyššího soudu"],
  },
  NSS: {
    name: "Nejvyšší správní soud",
    shortCode: "NSS",
    citationAliases: ["Nejvyššího správního soudu"],
  },
  OSCK: {
    name: "Okresní soud v Českém Krumlově",
    shortCode: "OS",
    citationAliases: [
      "Okresního soudu v Českém Krumlově",
      "OS v Českém Krumlově",
    ],
  },
  OSOV: {
    name: "Okresní soud v Ostravě",
    shortCode: "OS",
    citationAliases: ["Okresního soudu v Ostravě", "OS v Ostravě"],
  },
  OSZR: {
    name: "Okresní soud ve Žďáru nad Sázavou",
    shortCode: "OS",
    citationAliases: [
      "Okresního soudu ve Žďáru nad Sázavou",
      "OS ve Žďáru nad Sázavou",
    ],
  },
  US: {
    name: "Ústavní soud",
    shortCode: "ÚS",
    citationAliases: ["Ústavního soudu"],
  },
  VSOL: {
    name: "Vrchní soud v Olomouci",
    shortCode: "VS",
    citationAliases: ["Vrchního soudu v Olomouci", "VS v Olomouci"],
  },
  VSPH: {
    name: "Vrchní soud v Praze",
    shortCode: "VS",
    citationAliases: ["Vrchního soudu v Praze", "VS v Praze"],
  },
} as const satisfies Readonly<Record<string, RegisteredCourt>>;

export const SK_ECLI_COURT_REGISTRY = {
  KSBA: { name: "Krajský súd v Bratislave", shortCode: "KS" },
  KSBB: { name: "Krajský súd v Banskej Bystrici", shortCode: "KS" },
  KSKE: { name: "Krajský súd v Košiciach", shortCode: "KS" },
  KSNR: { name: "Krajský súd v Nitre", shortCode: "KS" },
  KSPO: { name: "Krajský súd v Prešove", shortCode: "KS" },
  KSTN: { name: "Krajský súd v Trenčíne", shortCode: "KS" },
  KSTT: { name: "Krajský súd v Trnave", shortCode: "KS" },
  KSZA: { name: "Krajský súd v Žiline", shortCode: "KS" },
  MSBA1: { name: "Mestský súd Bratislava I", shortCode: "MS" },
  MSBA2: { name: "Mestský súd Bratislava II", shortCode: "MS" },
  MSBA3: { name: "Mestský súd Bratislava III", shortCode: "MS" },
  MSBA4: { name: "Mestský súd Bratislava IV", shortCode: "MS" },
  MSKE: { name: "Mestský súd Košice", shortCode: "MS" },
  NSSR: { name: "Najvyšší súd Slovenskej republiky", shortCode: "NS" },
  NSSSR: {
    name: "Najvyšší správny súd Slovenskej republiky",
    shortCode: "NSS",
  },
  OSBA1: { name: "Okresný súd Bratislava I", shortCode: "OS" },
  OSBA5: { name: "Okresný súd Bratislava V", shortCode: "OS" },
  OSBB: { name: "Okresný súd Banská Bystrica", shortCode: "OS" },
  OSBJ: { name: "Okresný súd Bardejov", shortCode: "OS" },
  OSBN: { name: "Okresný súd Bánovce nad Bebravou", shortCode: "OS" },
  OSBR: { name: "Okresný súd Brezno", shortCode: "OS" },
  OSCA: { name: "Okresný súd Čadca", shortCode: "OS" },
  OSDK: { name: "Okresný súd Dolný Kubín", shortCode: "OS" },
  OSDS: { name: "Okresný súd Dunajská Streda", shortCode: "OS" },
  OSGA: { name: "Okresný súd Galanta", shortCode: "OS" },
  OSHE: { name: "Okresný súd Humenné", shortCode: "OS" },
  OSKE1: { name: "Okresný súd Košice I", shortCode: "OS" },
  OSKE2: { name: "Okresný súd Košice II", shortCode: "OS" },
  OSKE3: { name: "Okresný súd Košice okolie", shortCode: "OS" },
  OSKK: { name: "Okresný súd Kežmarok", shortCode: "OS" },
  OSKN: { name: "Okresný súd Komárno", shortCode: "OS" },
  OSLC: { name: "Okresný súd Lučenec", shortCode: "OS" },
  OSLM: { name: "Okresný súd Liptovský Mikuláš", shortCode: "OS" },
  OSLV: { name: "Okresný súd Levice", shortCode: "OS" },
  OSMA: { name: "Okresný súd Malacky", shortCode: "OS" },
  OSMI: { name: "Okresný súd Michalovce", shortCode: "OS" },
  OSMT: { name: "Okresný súd Martin", shortCode: "OS" },
  OSNM: { name: "Okresný súd Nové Mesto nad Váhom", shortCode: "OS" },
  OSNO: { name: "Okresný súd Námestovo", shortCode: "OS" },
  OSNR: { name: "Okresný súd Nitra", shortCode: "OS" },
  OSNZ: { name: "Okresný súd Nové Zámky", shortCode: "OS" },
  OSPB: { name: "Okresný súd Považská Bystrica", shortCode: "OS" },
  OSPD: { name: "Okresný súd Prievidza", shortCode: "OS" },
  OSPE: { name: "Okresný súd Partizánske", shortCode: "OS" },
  OSPK: { name: "Okresný súd Pezinok", shortCode: "OS" },
  OSPN: { name: "Okresný súd Piešťany", shortCode: "OS" },
  OSPO: { name: "Okresný súd Prešov", shortCode: "OS" },
  OSPP: { name: "Okresný súd Poprad", shortCode: "OS" },
  OSRA: { name: "Okresný súd Revúca", shortCode: "OS" },
  OSRK: { name: "Okresný súd Ružomberok", shortCode: "OS" },
  OSRS: { name: "Okresný súd Rimavská Sobota", shortCode: "OS" },
  OSRV: { name: "Okresný súd Rožňava", shortCode: "OS" },
  OSSE: { name: "Okresný súd Senica", shortCode: "OS" },
  OSSI: { name: "Okresný súd Skalica", shortCode: "OS" },
  OSSK: { name: "Okresný súd Svidník", shortCode: "OS" },
  OSSL: { name: "Okresný súd Stará Ľubovňa", shortCode: "OS" },
  OSSN: { name: "Okresný súd Spišská Nová Ves", shortCode: "OS" },
  OSTN: { name: "Okresný súd Trenčín", shortCode: "OS" },
  OSTO: { name: "Okresný súd Topoľčany", shortCode: "OS" },
  OSTT: { name: "Okresný súd Trnava", shortCode: "OS" },
  OSTV: { name: "Okresný súd Trebišov", shortCode: "OS" },
  OSVK: { name: "Okresný súd Veľký Krtíš", shortCode: "OS" },
  OSVT: { name: "Okresný súd Vranov nad Topľou", shortCode: "OS" },
  OSZA: { name: "Okresný súd Žilina", shortCode: "OS" },
  OSZH: { name: "Okresný súd Žiar nad Hronom", shortCode: "OS" },
  OSZV: { name: "Okresný súd Zvolen", shortCode: "OS" },
  SSPK: { name: "Špecializovaný trestný súd", shortCode: "ŠTS" },
  SpSBA: { name: "Správny súd v Bratislave", shortCode: "SpS" },
  SpSBB: { name: "Správny súd v Banskej Bystrici", shortCode: "SpS" },
  SpSKE: { name: "Správny súd v Košiciach", shortCode: "SpS" },
  USSR: { name: "Ústavný súd SR", shortCode: "ÚS" },
} as const satisfies Readonly<Record<string, RegisteredCourt>>;

export const EU_ECLI_COURT_REGISTRY = {
  C: { name: "Court of Justice", shortCode: "CJEU" },
  T: { name: "General Court", shortCode: "GC" },
} as const satisfies Readonly<Record<string, RegisteredCourt>>;

export const ECLI_COURT_REGISTRY = {
  ES: { TC: { name: "Tribunal Constitucional", shortCode: "TC" } },
  CE: {
    ECHR: { name: "European Court of Human Rights", shortCode: "ECHR" },
  },
  CZ: CZ_ECLI_COURT_REGISTRY,
  IT: {
    COST: { name: "Corte costituzionale", shortCode: "Corte cost." },
  },
  SK: SK_ECLI_COURT_REGISTRY,
  EU: EU_ECLI_COURT_REGISTRY,
} as const;
