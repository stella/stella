import { shortCaseName } from "./citation-draft";
import { isPlaceName, truncatedCaseName } from "./indigo-case-truncation";
import { STATES } from "./indigo-court";
import { PLACES } from "./indigo-places";

/** The Indigo Book, 2nd edition, table T11: words abbreviated in case names. */
const WORDS = {
  Academic: "Acad.",
  Academy: "Acad.",
  Accountancy: "Acct.",
  Accountant: "Acct.",
  Accounting: "Acct.",
  Administration: "Admin.",
  Administrative: "Admin.",
  Administrator: "Adm’r",
  Administratrix: "Adm’x",
  Advertising: "Advert.",
  Advocacy: "Advoc.",
  Advocate: "Advoc.",
  Affair: "Aff.",
  Africa: "Afr.",
  African: "Afr.",
  Agricultural: "Agric.",
  Agriculture: "Agric.",
  Alliance: "All.",
  Alternative: "Alt.",
  Amendment: "Amend.",
  America: "Am.",
  American: "Am.",
  Annual: "Ann.",
  Appellate: "App.",
  Arbitration: "Arb.",
  Arbitrator: "Arb.",
  Associate: "Assoc.",
  Association: "Ass’n",
  Atlantic: "Atl.",
  Attorney: "Att’y",
  Authority: "Auth.",
  Automobile: "Auto.",
  Automotive: "Auto.",
  Avenue: "Ave.",
  Bankruptcy: "Bankr.",
  Behavior: "Behav.",
  Behavioral: "Behav.",
  Board: "Bd.",
  Broadcaster: "Broad.",
  Broadcasting: "Broad.",
  Brotherhood: "Bhd.",
  Brothers: "Bros.",
  Building: "Bldg.",
  Business: "Bus.",
  Businesses: "Bus.",
  Capital: "Cap.",
  Casualties: "Cas.",
  Casualty: "Cas.",
  Catholic: "Cath.",
  Center: "Ctr.",
  Central: "Cent.",
  Centre: "Ctr.",
  Chemical: "Chem.",
  Children: "Child.",
  Chronicle: "Chron.",
  Circuit: "Cir.",
  Coalition: "Coal.",
  College: "Coll.",
  Commentary: "Comment.",
  Commission: "Comm’n",
  Commissioner: "Comm’r",
  Committee: "Comm.",
  Communication: "Commc’n",
  Community: "Cmty.",
  Company: "Co.",
  Comparative: "Compar.",
  Compensation: "Comp.",
  Computational: "Comput.",
  Computer: "Comput.",
  Computing: "Comput.",
  Condominium: "Condo.",
  Conference: "Conf.",
  Congress: "Cong.",
  Congressional: "Cong.",
  Consolidated: "Consol.",
  Construction: "Constr.",
  Contemporary: "Contemp.",
  Continental: "Cont’l",
  Contract: "Cont.",
  Conveyance: "Conv.",
  Conveyancer: "Conv.",
  Cooperation: "Coop.",
  Cooperative: "Coop.",
  Corporate: "Corp.",
  Corporation: "Corp.",
  Correctional: "Corr.",
  Corrections: "Corr.",
  Cosmetic: "Cosm.",
  Counseling: "Couns.",
  Counselor: "Couns.",
  Counselors: "Couns.",
  "Counselor’s": "Couns.",
  County: "Cnty.",
  Defend: "Def.",
  Defender: "Def.",
  Defense: "Def.",
  Defensive: "Def.",
  Delinquency: "Delinq.",
  Delinquent: "Delinq.",
  Department: "Dep’t",
  Detention: "Det.",
  Developer: "Dev.",
  Development: "Dev.",
  Digest: "Dig.",
  Digital: "Digit.",
  Diplomacy: "Dipl.",
  Director: "Dir.",
  Discount: "Disc.",
  Dispute: "Disp.",
  Distributing: "Distrib.",
  Distribution: "Distrib.",
  Distributor: "Distrib.",
  District: "Dist.",
  Division: "Div.",
  Doctor: "Dr.",
  East: "E.",
  Eastern: "E.",
  Economic: "Econ.",
  Economical: "Econ.",
  Economics: "Econ.",
  Economy: "Econ.",
  Editor: "Ed.",
  Editorial: "Ed.",
  Educate: "Educ.",
  Educating: "Educ.",
  Education: "Educ.",
  Educational: "Educ.",
  Educator: "Educ.",
  Electric: "Elec.",
  Electrical: "Elec.",
  Electricity: "Elec.",
  Electronic: "Elec.",
  Employee: "Emp.",
  Employer: "Emp.",
  Employment: "Emp.",
  Enforcement: "Enf’t",
  Engineer: "Eng’r",
  Engineering: "Eng’g",
  English: "Eng.",
  Enterprise: "Enter.",
  Entertainment: "Ent.",
  Environment: "Env’t",
  Environmental: "Env’t",
  Equality: "Equal.",
  Equipment: "Equip.",
  Estate: "Est.",
  Examiner: "Exam’r",
  Exchange: "Exch.",
  Executive: "Exec.",
  Executor: "Ex’r",
  Executrix: "Ex’x",
  Exploration: "Expl.",
  Exploratory: "Expl.",
  Exportation: "Exp.",
  Exporter: "Exp.",
  Faculty: "Fac.",
  Federal: "Fed.",
  Federation: "Fed’n",
  Fidelity: "Fid.",
  Finance: "Fin.",
  Financial: "Fin.",
  Financing: "Fin.",
  Fortnightly: "Fort.",
  Forum: "F.",
  Foundation: "Found.",
  General: "Gen.",
  Global: "Glob.",
  Government: "Gov’t",
  Group: "Grp.",
  Guarantor: "Guar.",
  Guaranty: "Guar.",
  Hispanic: "Hisp.",
  Historical: "Hist.",
  History: "Hist.",
  Hospital: "Hosp.",
  Hospitality: "Hosp.",
  Housing: "Hous.",
  Human: "Hum.",
  Import: "Imp.",
  Importation: "Imp.",
  Importer: "Imp.",
  Incorporated: "Inc.",
  Indemnity: "Indem.",
  Independence: "Indep.",
  Independent: "Indep.",
  Industrial: "Indus.",
  Industries: "Indus.",
  Industry: "Indus.",
  Inequality: "Ineq.",
  Information: "Info.",
  Institute: "Inst.",
  Institution: "Inst.",
  Insurance: "Ins.",
  Intellectual: "Intell.",
  Intelligence: "Intel.",
  Interdisciplinary: "Interdisc.",
  Interest: "Int.",
  International: "Int’l",
  Investment: "Inv.",
  Investor: "Inv.",
  Journal: "J.",
  Journals: "J.",
  Judicial: "Jud.",
  Juridical: "Jurid.",
  Jurisprudence: "Juris.",
  Justice: "Just.",
  Juvenile: "Juv.",
  Labor: "Lab.",
  Laboratory: "Lab.",
  Law: "L.",
  Lawyer: "Law.",
  Legislate: "Legis.",
  Legislation: "Legis.",
  Legislative: "Legis.",
  Liability: "Liab.",
  Librarian: "Libr.",
  Library: "Libr.",
  Limited: "Ltd.",
  Litigation: "Litig.",
  Local: "Loc.",
  Machine: "Mach.",
  Machinery: "Mach.",
  Magazine: "Mag.",
  Maintenance: "Maint.",
  Management: "Mgmt.",
  Manufacturer: "Mfr.",
  Manufacturing: "Mfg.",
  Maritime: "Mar.",
  Market: "Mkt.",
  Marketing: "Mktg.",
  Matrimonial: "Matrim.",
  Mechanic: "Mech.",
  Mechanical: "Mech.",
  Medical: "Med.",
  Medicinal: "Med.",
  Medicine: "Med.",
  Memorial: "Mem’l",
  Merchandise: "Merch.",
  Merchandising: "Merch.",
  Merchant: "Merch.",
  Metropolitan: "Metro.",
  Military: "Mil.",
  Mineral: "Min.",
  Modern: "Mod.",
  Mortgage: "Mortg.",
  Municipal: "Mun.",
  Municipality: "Mun.",
  Mutual: "Mut.",
  National: "Nat’l",
  Nationality: "Nat’y",
  Natural: "Nat.",
  Negligence: "Negl.",
  Negotiation: "Negot.",
  Negotiator: "Negot.",
  Newsletter: "Newsl.",
  North: "N.",
  Northeast: "Ne.",
  Northeastern: "Ne.",
  Northern: "N.",
  Northwest: "Nw.",
  Northwestern: "Nw.",
  Number: "No.",
  Office: "Off.",
  Official: "Off.",
  Opinion: "Op.",
  Order: "Ord.",
  Organization: "Org.",
  Organizing: "Org.",
  Pacific: "Pac.",
  Parish: "Par.",
  Partnership: "P’ship",
  Patent: "Pat.",
  Person: "Pers.",
  Personal: "Pers.",
  Personnel: "Pers.",
  Perspective: "Persp.",
  Pharmaceutic: "Pharm.",
  Pharmaceutical: "Pharm.",
  Philosophical: "Phil.",
  Philosophy: "Phil.",
  Planning: "Plan.",
  Policy: "Pol’y",
  Politic: "Pol.",
  Political: "Pol.",
  Politics: "Pol.",
  Practical: "Prac.",
  Practice: "Prac.",
  Practitioner: "Prac.",
  Preservation: "Pres.",
  Preserve: "Pres.",
  Privacy: "Priv.",
  Private: "Priv.",
  Probate: "Prob.",
  Probation: "Prob.",
  Problems: "Probs.",
  Procedure: "Proc.",
  Proceedings: "Proc.",
  Product: "Prod.",
  Production: "Prod.",
  Profession: "Pro.",
  Professional: "Pro.",
  Property: "Prop.",
  Protection: "Prot.",
  Psychological: "Psych.",
  Psychologist: "Psych.",
  Psychology: "Psych.",
  Public: "Pub.",
  Publication: "Publ’n",
  Publishing: "Publ’g",
  Quarterly: "Q.",
  Railroad: "R.R.",
  Railway: "Ry.",
  Record: "Rec.",
  Referee: "Ref.",
  Refinement: "Refin.",
  Refining: "Refin.",
  Regional: "Reg’l",
  Register: "Reg.",
  Regulation: "Regul.",
  Regulator: "Regul.",
  Regulatory: "Regul.",
  Rehabilitation: "Rehab.",
  Rehabilitative: "Rehab.",
  Relation: "Rel.",
  Report: "Rep.",
  Reproduction: "Reprod.",
  Reproductive: "Reprod.",
  Research: "Rsch.",
  Reservation: "Rsrv.",
  Reserve: "Rsrv.",
  Resolution: "Resol.",
  Resource: "Res.",
  Resources: "Res.",
  Responsibility: "Resp.",
  Restaurant: "Rest.",
  Retirement: "Ret.",
  Review: "Rev.",
  Revista: "Rev.",
  Rights: "Rts.",
  Road: "Rd.",
  Savings: "Sav.",
  School: "Sch.",
  Science: "Sci.",
  Scientific: "Sci.",
  Scottish: "Scot.",
  Secretary: "Sec’y",
  Securities: "Sec.",
  Security: "Sec.",
  Sentencing: "Sent’g",
  Service: "Serv.",
  Shareholder: "S’holder",
  Social: "Soc.",
  Society: "Soc’y",
  Sociological: "Socio.",
  Sociology: "Socio.",
  Solicitor: "Solic.",
  Solution: "Sol.",
  South: "S.",
  Southeast: "Se.",
  Southeastern: "Se.",
  Southern: "S.",
  Southwest: "Sw.",
  Southwestern: "Sw.",
  Statistic: "Stat.",
  Statistical: "Stat.",
  Statistics: "Stat.",
  Steamship: "S.S.",
  Steamships: "S.S.",
  Stockholder: "S’holder",
  Street: "St.",
  Studies: "Stud.",
  Subcommittee: "Subcomm.",
  Surety: "Sur.",
  System: "Sys.",
  Systems: "Sys.",
  Taxation: "Tax’n",
  Teacher: "Tchr.",
  Technical: "Tech.",
  Technique: "Tech.",
  Technological: "Tech.",
  Technology: "Tech.",
  Telecommunication: "Telecomm.",
  Telegraph: "Tel.",
  Telephone: "Tel.",
  Temporary: "Temp.",
  Township: "Twp.",
  Transcontinental: "Transcon.",
  Transnational: "Transnat’l",
  Transport: "Transp.",
  Transportation: "Transp.",
  Tribune: "Trib.",
  Trust: "Tr.",
  Trustee: "Tr.",
  Turnpike: "Tpk.",
  Uniform: "Unif.",
  University: "Univ.",
  Urban: "Urb.",
  Utility: "Util.",
  Village: "Vill.",
  Week: "Wk.",
  Weekly: "Wkly.",
  West: "W.",
  Western: "W.",
  Yearbook: "Y.B.",
} as const;

const abbreviationsOf = (
  table: Readonly<Record<string, string>>,
): ReadonlyMap<string, string> => new Map(Object.entries(table));

const WORD_ABBREVIATIONS = abbreviationsOf(WORDS);
const PLACE_ABBREVIATIONS = abbreviationsOf({ ...PLACES, ...STATES });

/** Names of several words, which T11 and T12 abbreviate as one. */
const PHRASES: readonly (readonly [RegExp, string])[] = [
  [/\bUnited States\b(?: of America\b)?/gu, "U.S."],
  [/\bSupreme Court\b/gu, "Sup. Ct."],
  [/\bArtificial Intelligence\b/gu, "A.I."],
  ...[...PLACE_ABBREVIATIONS]
    .filter(([place]) => place.includes(" "))
    .toSorted(([left], [right]) => right.length - left.length)
    .map(
      ([place, abbreviation]) =>
        [new RegExp(`\\b${place}\\b`, "gu"), abbreviation] as const,
    ),
];

/** T11: a plural adds "s" to the abbreviation, inside its period. */
const pluralOf = (abbreviation: string): string =>
  abbreviation.endsWith(".")
    ? `${abbreviation.slice(0, -1)}s.`
    : `${abbreviation}s`;

const singularsOf = (word: string): readonly string[] => [
  ...(word.endsWith("ies") ? [`${word.slice(0, -3)}y`] : []),
  ...(word.endsWith("s") ? [word.slice(0, -1)] : []),
];

const abbreviatedWord = (word: string): string => {
  const listed = WORD_ABBREVIATIONS.get(word) ?? PLACE_ABBREVIATIONS.get(word);
  if (listed !== undefined) {
    return listed;
  }
  for (const singular of singularsOf(word)) {
    const abbreviation = WORD_ABBREVIATIONS.get(singular);
    if (abbreviation !== undefined) {
      return pluralOf(abbreviation);
    }
  }
  return word;
};

/** A whole word: never part of a hyphenated or already abbreviated name. */
const WORD_RE = /(?<![\p{L}\p{N}.’'-])\p{Lu}\p{Ll}+(?![\p{L}\p{N}.-])/gu;
const AND_RE = / and /gu;
const LEADING_PHRASE_RE = /^(?:In re|Ex parte) (?:the )?/u;
/** R11.5.13; every other party of one word is a name, kept as it stands. */
const COMMISSIONER = "Commissioner";

const RELATOR_SEPARATOR = " ex rel. ";

/**
 * One side of a truncated case name as a citation abbreviates it (R11.3). A
 * place that is itself the party is spelled out (R11.3.2, R11.5.8), and so is
 * a party of one word, which is a surname far more often than a common word.
 */
const abbreviatedParty = (party: string): string => {
  const lead = LEADING_PHRASE_RE.exec(party)?.[0] ?? "";
  const name = party.slice(lead.length);
  if (name === COMMISSIONER) {
    return `${lead}${abbreviatedWord(name)}`;
  }
  if (!name.includes(" ") || isPlaceName(name) || isMunicipality(name)) {
    return party;
  }
  let shortened = name;
  for (const [phrase, abbreviation] of PHRASES) {
    shortened = shortened.replaceAll(phrase, () => abbreviation);
  }
  return `${lead}${shortened
    .replaceAll(AND_RE, " & ")
    .replaceAll(WORD_RE, (word, offset: number) =>
      // T11: "Law" as the first word is not abbreviated.
      word === "Law" && offset === 0 ? word : abbreviatedWord(word),
    )}`;
};

const MUNICIPALITY_RE =
  /^(?:City|County|Borough|Town|Township|Village) of .*?(?<last>[^ ]+)$/u;

/**
 * "City of New York", "Town of North Hempstead": the party is the place. One
 * that ends on a common word is a body of it: "City of Chattanooga Beer Bd."
 */
const isMunicipality = (party: string): boolean => {
  const last = MUNICIPALITY_RE.exec(party)?.groups?.["last"];
  return last !== undefined && !WORD_ABBREVIATIONS.has(last);
};

const PARTIES_SEPARATOR = " v. ";

const abbreviated = (name: string): string =>
  name
    .split(PARTIES_SEPARATOR)
    .map((side) =>
      side
        .split(RELATOR_SEPARATOR)
        .map(abbreviatedParty)
        .join(RELATOR_SEPARATOR),
    )
    .join(PARTIES_SEPARATOR);

/**
 * A case name in a citation: "Google LLC v. Oracle Am., Inc."; `courtOf` is
 * the state whose court decided, as T12.1 abbreviates it.
 */
export const abbreviatedCaseName = (
  name: string,
  courtOf: string | null,
): string => abbreviated(truncatedCaseName(name, courtOf));

/** R15.2.2 and R15.2.3: the name a later note calls the case by. */
export const laterCaseName = (name: string, courtOf: string | null): string => {
  const truncated = truncatedCaseName(name, courtOf);
  const [first = truncated, second] = truncated.split(PARTIES_SEPARATOR);
  return abbreviated(
    second !== undefined && isPlaceName(first)
      ? second
      : shortCaseName(truncated),
  );
};
