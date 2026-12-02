import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import type { AppliedProvisionVersion } from "@stll/api-contract/provision-applied-version";

import {
  instrumentPathStarts,
  readInstrumentProvisionPaths,
  startsInstrumentProvisionPath,
} from "./instrument-provision-path";
import {
  ECHR_PROTOCOL_WORKS,
  type EuOrInternationalInstrumentIdentity,
  primaryInstrumentEditionCelex,
} from "./instrument-provision-reference";
import { instrumentSpanIndex } from "./instrument-span-index";
import { readCanonicalRoman } from "./roman-numeral";

type Span = { start: number; end: number };
export type NamedInstrumentReference = Span &
  (
    | {
        status: "resolved";
        identity: EuOrInternationalInstrumentIdentity;
        evidenceSpan: Span;
        appliedVersion: AppliedProvisionVersion;
      }
    | {
        status: "unbound";
        reason:
          | "unsupported-instrument"
          | "definition-binding-unsupported"
          | "unsupported-edition"
          | "instrument-continuation"
          | "contradicted-number";
      }
  );

const GAP = String.raw`[\t\p{Zs}]{1,16}`;
const words = (pattern: string): string =>
  pattern.replaceAll(" ", () => GAP).replaceAll("’", "[’']");
const titlePattern = (pattern: string): RegExp =>
  new RegExp(
    String.raw`(?<![\p{L}\p{N}])(?:${words(pattern)})(?![\p{L}\p{N}])`,
    "giu",
  );

const ACT_TITLE_CONTINUATION =
  /^(?:\s{1,16}|\s{0,16}[-–]\s{0,16})(?:(?:ratification|implementation|promulgation)\s{1,16})?(?:Act|Law|Code|Bill|Statute|zákon\p{L}{0,8}|ustaw\p{L}{0,8}|Gesetz\p{L}{0,8}|loi|legge|törvény\p{L}{0,12})(?![\p{L}\p{N}])/iu;
export const hasInstrumentActTitleContinuation = (tail: string): boolean =>
  ACT_TITLE_CONTINUATION.test(tail);
const PROTOCOL_WORKS = new Map(Object.entries(ECHR_PROTOCOL_WORKS));

/** Registry-backed full names, never a generic convention or a local short name.
 * CoE Treaty Office: ETS005 and ETS009. Protocol titles own the embedded parent.
 */
const CONVENTION_TITLES = [
  String.raw`(?:Evropsk(?:á|é|ou) )?Úmluv(?:a|y|ě|u|ou) o ochraně lidských práv a základních svobod`,
  String.raw`(?:Európsk(?:y|eho|emu|ym) )?Dohovor(?:u|om)? o ochrane ľudských práv a základných slobôd`,
  String.raw`(?:Europejsk(?:a|iej|ą) )?Konwencj(?:a|i|ę|ą) o ochronie praw człowieka i podstawowych wolności`,
  String.raw`(?:az? )?emberi jogok és (?:az )?alapvető szabadságok védelméről szóló egyezmény(?:ének|ben|t)?`,
  String.raw`(?:European )?Convention for the Protection of Human Rights and Fundamental Freedoms`,
  String.raw`(?:Europäische[nr]? )?Konvention zum Schutze? der Menschenrechte und Grundfreiheiten`,
  String.raw`Convention de sauvegarde des droits de l’homme et des libertés fondamentales`,
  String.raw`Convenzione per la salvaguardia dei diritti dell’uomo e delle libertà fondamentali`,
].map(titlePattern);

// Numbered protocol + proved parent, or the official unnumbered first-Protocol title.
const PROTOCOL_PREFIX = new RegExp(
  String.raw`(?<!\p{L})(?<prefix>(?:
  (?:Dodatkov(?:ý|ého|ému|ým) |Prv(?:ý|ého|ému|ým) dodatkov(?:ý|ého|ému|ým) )?protokol(?:u|om)?(?: (?:č\.?|číslo) (?<sk>\d{1,2}(?:bis)?|[IVX]{1,5}))? k |
  (?:Dodatkov(?:ý|ého|ému|ým) )?protokol(?:u|em)?(?: (?:č\.?|číslo) (?<cs>\d{1,2}(?:bis)?|[IVX]{1,5}))? k |
  (?:Additional |First )?Protocol(?: (?:No\.?|number) (?<en>\d{1,2}(?:bis)?|[IVX]{1,5}))? (?:to (?:the )?|amending the )|
  Protocole (?:additionnel |n[°o]\.? (?<fr>\d{1,2}(?:bis)?|[IVX]{1,5}) )?(?:à la |à l’)|
  (?:Zusatzprotokoll|Protokoll Nr\.? (?<de>\d{1,2}(?:bis)?|[IVX]{1,5})) (?:zur |zu der )|
  Protocollo (?:addizionale |n\.? (?<it>\d{1,2}(?:bis)?|[IVX]{1,5}) )?(?:alla |all’)|
  Protok(?:ó|o)(?:ł|łu) (?:nr (?<pl>\d{1,2}(?:bis)?|[IVX]{1,5}) )?do ))$`
    .replaceAll(/\n\s*/gu, "")
    .replaceAll(" ", () => GAP)
    .replaceAll("’", "[’']"),
  "iu",
);

const PROTOCOL_WORD =
  /(?<!\p{L})(?:protokol\p{L}{0,6}|protok(?:ó|o)ł\p{L}{0,6}|protocol(?:lo)?|protocole|Zusatzprotokoll|jegyzőkönyv\p{L}{0,12})(?!\p{L})/giu;
const SHORT_NAME =
  /(?<!\p{L})(?:Dohovor(?:u|om)?|Úmluv(?:a|y|ě|u|ou)|Convention|Konwencj(?:a|i|ę|ą)|Egyezmény(?:ének|ben|t)?|Konvention|Convenzione|ECHR|EKPC|EMRK|EJEE)(?!\p{L})/giu;

type PrimaryWork = Extract<
  EuOrInternationalInstrumentIdentity,
  { kind: "primary" }
>["work"];
const PRIMARY_TITLES: readonly {
  work: PrimaryWork;
  patterns: readonly string[];
}[] = [
  {
    work: "tec",
    patterns: [
      "Treaty establishing the European Community",
      "Traité instituant la Communauté européenne",
      "Vertrag zur Gründung der Europäischen Gemeinschaft",
      "Trattato che istituisce la Comunità europea",
      "Smlouvy? o založení Evropského společenství",
      "Zmluvy? o založení Európskeho spoločenstva",
      "Traktatu? ustanawiając(?:ego|y) Wspólnotę Europejską",
      "Európai Közösséget létrehozó szerződés(?:ének)?",
    ],
  },
  {
    work: "eec",
    patterns: [
      "Treaty establishing the European Economic Community",
      "Traité instituant la Communauté économique européenne",
      "Vertrag zur Gründung der Europäischen Wirtschaftsgemeinschaft",
      "Trattato che istituisce la Comunità economica europea",
      "Smlouvy? o založení Evropského hospodářského společenství",
      "Zmluvy? o založení Európskeho hospodárskeho spoločenstva",
      "Traktatu? ustanawiając(?:ego|y) Europejską Wspólnotę Gospodarczą",
      "Európai Gazdasági Közösséget létrehozó szerződés(?:ének)?",
    ],
  },
  {
    work: "euratom",
    patterns: [
      "Treaty establishing the European Atomic Energy Community",
      "Traité instituant la Communauté européenne de l’énergie atomique",
      "Vertrag zur Gründung der Europäischen Atomgemeinschaft",
      "Trattato che istituisce la Comunità europea dell’energia atomica",
      "Smlouvy? o založení Evropského společenství pro atomovou energii",
      "Zmluvy? o založení Európskeho spoločenstva pre atómovú energiu",
      "Traktatu? ustanawiając(?:ego|y) Europejską Wspólnotę Energii Atomowej",
      "Európai Atomenergia-közösséget létrehozó szerződés(?:ének)?",
    ],
  },
  {
    work: "ecsc",
    patterns: [
      "Treaty establishing the European Coal and Steel Community",
      "Traité instituant la Communauté européenne du charbon et de l’acier",
      "Vertrag über die Gründung der Europäischen Gemeinschaft für Kohle und Stahl",
      "Trattato che istituisce la Comunità europea del carbone e dell’acciaio",
      "Smlouvy? o založení Evropského společenství uhlí a oceli",
      "Zmluvy? o založení Európskeho spoločenstva uhlia a ocele",
      "Traktatu? ustanawiając(?:ego|y) Europejską Wspólnotę Węgla i Stali",
      "Európai Szén- és Acélközösséget létrehozó szerződés(?:ének)?",
    ],
  },
];

type ConventionQualifier = {
  length: number;
  protocol?: string;
  series?: string;
  reason?: "instrument-continuation" | "contradicted-number";
};
const NAMED_INSTRUMENT_CLAUSE_END = new RegExp(
  String.raw`^(?:(?:dále|ďalej)${GAP}(?:jen|len)|postupom|uznesením|uzneseniami|rozhodnutiami${GAP}všeobecných${GAP}súdov|označeným${GAP}uznesením|boli|napadnut(?:ým|ou)${GAP}uznesen\p{L}{0,6}|since(?=[\t\p{Zs}]{0,16},)|a${GAP}výhrady${GAP}s${GAP}ním${GAP}spojené${GAP}(?:jsou|sú))(?![\p{L}\p{N}])`,
  "iu",
);
// These forms qualify the same name without selecting an instrument or edition.
const SAME_INSTRUMENT_PUBLICATION = new RegExp(
  String.raw`^(?:(?:publikované|vyhlášené)${GAP}pod${GAP}č\.?${GAP}\d{1,4}/\d{2,4}${GAP}(?:Sb|Zb)\.(?!\p{L})|\(č\.?${GAP}\d{1,4}/\d{2,4}${GAP}(?:Sb|Zb)\.\))`,
  "iu",
);
const OPTIONAL_GAP = String.raw`[\t\p{Zs}]{0,16}`;
const QUOTED_SHORT_NAME = String.raw`(?:"[^"()\r\n]{1,96}"|'[^'()\r\n]{1,96}'|„[^“()\r\n]{1,96}“|“[^”()\r\n]{1,96}”|«[^»()\r\n]{1,96}»|,,[^“()\r\n]{1,96}“)`;
const DEFINITION_MARKER = words(
  "(?:dále jen|ďalej len|hereinafter(?: referred to as)?|a továbbiakban|dalej|im Folgenden|ci-après|di seguito)",
);
const CALENDAR_DATE = String.raw`(?:[0-3]?\d\.${OPTIONAL_GAP}[01]?\d\.${OPTIONAL_GAP}\d{4}|\d{4}-[01]\d-[0-3]\d|[0-3]?\d${GAP}(?:January|February|March|April|May|June|July|August|September|October|November|December)${GAP}\d{4})`;
const DATE_MARKER = words(
  "(?:signed(?: on)?|adopted(?: on)?|podepsan(?:é|á|ý)(?: dne)?|přijat(?:é|á|ý)(?: dne)?|podpísan(?:é|á|ý)(?: dňa)?|prijat(?:é|á|ý)(?: dňa)?)",
);
// This recognizes a closed title qualifier, never an alias binding or scope.
const SAFE_TITLE_PARENTHETICAL = new RegExp(
  String.raw`^\(${OPTIONAL_GAP}(?:(?<definition>${DEFINITION_MARKER}(?:${GAP}|${OPTIONAL_GAP}:${OPTIONAL_GAP})${QUOTED_SHORT_NAME})|${DATE_MARKER}${GAP}${CALENDAR_DATE})${OPTIONAL_GAP}\)`,
  "iu",
);
const NAMED_INSTRUMENT_CLAUSE_LINK = new RegExp(
  String.raw`^(?:resp\.|jakož${GAP}i|and|or|a|nebo|alebo|či|lub|i|et|ou|und|oder|e|o|és|vagy)${GAP}`,
  "iu",
);
const COORDINATED_COMMON_CLAUSE = /^(?:práv|práva|princíp)(?![\p{L}\p{N}])/iu;
const QUALIFIED_RIGHTS_CLAUSE = new RegExp(
  String.raw`^základného${GAP}práva${GAP}na(?![\p{L}\p{N}])`,
  "iu",
);
const DEFINITION_COMMA_RIGHTS_CLAUSE = new RegExp(
  String.raw`^(?:základného${GAP})?práva${GAP}na(?![\p{L}\p{N}])`,
  "iu",
);
const QUALIFIER_SEPARATOR = /^[\t\p{Zs}]{0,16}(?:,[\t\p{Zs}]{0,16})?/u;

/** Only closed publication, definition and date forms are transparent. */
const transparentInstrumentQualifiers = (tail: string) => {
  let length = 0;
  let definition = false;
  while (length < tail.length) {
    const separator = QUALIFIER_SEPARATOR.exec(tail.slice(length));
    const start = length + (separator?.[0].length ?? 0);
    const rest = tail.slice(start);
    const qualifier =
      SAME_INSTRUMENT_PUBLICATION.exec(rest) ??
      SAFE_TITLE_PARENTHETICAL.exec(rest);
    if (qualifier === null) {
      break;
    }
    definition = definition || qualifier.groups?.["definition"] !== undefined;
    length = start + qualifier[0].length;
  }
  return { length, definition };
};
const transparentInstrumentQualifierPrefix = (tail: string): number =>
  transparentInstrumentQualifiers(tail).length;

/** A name ends at a delimiter, a next citation, or a read procedural clause. */
const namedInstrumentTitleEnds = (tail: string): boolean => {
  const transparent = transparentInstrumentQualifiers(tail);
  let rest = tail.slice(transparent.length).trimStart();
  const comma = rest.startsWith(",");
  if (comma) {
    rest = rest.slice(1).trimStart();
  }
  // Every other parenthetical is unresolved, whatever words it contains.
  if (rest.startsWith("(") || rest.startsWith("[")) {
    return false;
  }
  if (
    rest === "" ||
    /^[.;:!?)\]”’"']/u.test(rest) ||
    instrumentPathStarts(rest).includes(0) ||
    NAMED_INSTRUMENT_CLAUSE_END.test(rest) ||
    (transparent.definition &&
      comma &&
      DEFINITION_COMMA_RIGHTS_CLAUSE.test(rest))
  ) {
    return true;
  }
  const link = NAMED_INSTRUMENT_CLAUSE_LINK.exec(rest);
  if (link === null) {
    return false;
  }
  const next = rest.slice(link[0].length);
  // Only a new provision or a read common-noun clause closes coordination.
  // Another instrument head, including a genitive protocol, stays ambiguous.
  return (
    startsInstrumentProvisionPath(next) ||
    /^č\.l\.[\t\p{Zs}]{1,16}\d/iu.test(next) ||
    COORDINATED_COMMON_CLAUSE.test(next) ||
    (link[0].trim().toLowerCase() === "a" && QUALIFIED_RIGHTS_CLAUSE.test(next))
  );
};

const PROTOCOL_SUBJECT_TITLE = new RegExp(
  String.raw`^(?:${GAP}|[\t\p{Zs}]{0,16},[\t\p{Zs}]{0,16})${words("concerning the abolition of the death penalty(?<all> in all circumstances)?")}(?!\p{L})`,
  "iu",
);
const conventionQualifier = (tail: string): ConventionQualifier => {
  const qualifierPrefixLength = transparentInstrumentQualifierPrefix(tail);
  const title = PROTOCOL_SUBJECT_TITLE.exec(tail.slice(qualifierPrefixLength));
  let length = qualifierPrefixLength + (title?.[0].length ?? 0);
  let identityEnd = title === null ? 0 : length;
  length += transparentInstrumentQualifierPrefix(tail.slice(length));
  const numbered =
    /^[\t\p{Zs}]{0,16}(?:,[\t\p{Zs}]{0,16})?\(Protocol[\t\p{Zs}]{1,16}(?:No\.?|number)[\t\p{Zs}]{1,16}(?<number>\d{1,4})\)/iu.exec(
      tail.slice(length),
    );
  length += numbered?.[0].length ?? 0;
  if (numbered !== null) {
    identityEnd = length;
  }
  length += transparentInstrumentQualifierPrefix(tail.slice(length));
  let titleNumber: string | undefined;
  if (title !== null) {
    titleNumber = title.groups?.["all"] ? "13" : "6";
  }
  const printedNumber = numbered?.groups?.["number"];
  if (
    titleNumber !== undefined &&
    printedNumber !== undefined &&
    titleNumber !== printedNumber
  ) {
    return { length, reason: "contradicted-number" };
  }
  const series =
    /^[\t\p{Zs}]{1,16}\(?(?:(?:ETS|CETS)[\t\p{Zs}]{1,16})?(?:No\.?|Nr\.?|č\.?)[\t\p{Zs}]{1,16}(?<series>\d{1,3})\)?(?!\d)/iu.exec(
      tail.slice(length),
    );
  length += series?.[0].length ?? 0;
  if (series !== null) {
    identityEnd = length;
  }
  if (
    (title !== null || numbered !== null) &&
    !namedInstrumentTitleEnds(tail.slice(length))
  ) {
    return {
      length: Math.min(tail.length, 512),
      reason: "instrument-continuation",
    };
  }
  // A transparent qualifier alone does not enlarge the identity-proof occurrence. If an
  // identity-bearing qualifier follows it, retain the whole intervening span.
  const result: ConventionQualifier = {
    length: identityEnd,
  };
  const protocol = printedNumber ?? titleNumber;
  const seriesNumber = series?.groups?.["series"];
  if (protocol !== undefined) {
    result.protocol = protocol;
  }
  if (seriesNumber !== undefined) {
    result.series = seriesNumber;
  }
  return result;
};

const treatySeriesMatches = (printed: string, work: string): boolean => {
  const number = parseIntegerToken(printed, {
    sign: "unsigned",
    min: 1,
    max: 999,
  });
  const registered = parseIntegerToken(work.replace(/^(?:ets|cets)-/u, ""), {
    sign: "unsigned",
    min: 1,
    max: 999,
  });
  return (
    number.isOk() && registered.isOk() && number.value === registered.value
  );
};

const protocolNumberConflicts = (
  printed: string | undefined,
  qualified: string,
): boolean => printed !== undefined && printed !== qualified;

/** No definitions or document context are consulted: direct names only. */
const unparsedProtocolStart = (leading: string): number | null => {
  const last = [...leading.matchAll(PROTOCOL_WORD)].at(-1);
  if (
    last === undefined ||
    /[.;!?]/u.test(
      leading
        .slice(last.index + last[0].length)
        .replace(/(?<!\p{L})(?:No|Nr|č|n)\./giu, ""),
    )
  ) {
    return null;
  }
  return last.index;
};

// A first-Protocol title cannot start inside an unparsed title modifier.
const supportedProtocolPrefix = ({
  leading,
  number,
  titleSupported,
}: {
  leading: string;
  number: string | undefined;
  titleSupported: boolean;
}): boolean => {
  if (!titleSupported) {
    return false;
  }
  if (number !== undefined) {
    return true;
  }
  const priorWord = /[\p{L}\p{N}]{1,32}[\t\p{Zs}]{1,16}$/u.exec(leading);
  if (
    priorWord === null ||
    /^(?:of|the|to|under|and|or|in|by|on|with|see|a|an|z|ze|v|ve|k|ku|i|oraz|do|de|du|la|le|der|des|dem|die|das|und|zur|zum|del|della|il|lo|az|és)[\t\p{Zs}]+$/iu.test(
      priorWord[0],
    )
  ) {
    return true;
  }
  if (!/^\d+[a-z]?[\t\p{Zs}]+$/iu.test(priorWord[0])) {
    return false;
  }
  const path = leading.trimEnd();
  return instrumentPathStarts(path).some(
    (at) => readInstrumentProvisionPaths(path.slice(at)).status === "resolved",
  );
};

const conventionReference = (
  text: string,
  match: RegExpExecArray,
): NamedInstrumentReference => {
  let start = match.index;
  let end = start + match[0].length;
  const leadingStart = Math.max(0, start - 160);
  const leading = text.slice(leadingStart, start);
  const protocol = PROTOCOL_PREFIX.exec(leading);
  let supported = !hasInstrumentActTitleContinuation(
    text.slice(end, end + 128),
  );
  let protocolTitle = false;
  let printedProtocolNumber: string | undefined;
  let parsedProtocolTitle = false;
  let contradictoryPrefix = false;
  let protocolWork:
    (typeof ECHR_PROTOCOL_WORKS)[keyof typeof ECHR_PROTOCOL_WORKS] | undefined;
  if (protocol !== null) {
    start = leadingStart + protocol.index;
    protocolTitle = true;
    parsedProtocolTitle = true;
    const groups: Readonly<Record<string, string | undefined>> =
      protocol.groups ?? {};
    const number = Object.entries(groups).find(
      ([key, value]) => key !== "prefix" && value !== undefined,
    )?.[1];
    // The unnumbered Slovak/Czech form needs "additional", unlike the official English title.
    const protocolNumber =
      number !== undefined && /^[IVX]+$/u.test(number)
        ? readCanonicalRoman(number)
        : null;
    printedProtocolNumber =
      protocolNumber === null ? number : String(protocolNumber);
    protocolWork =
      number === undefined
        ? undefined
        : PROTOCOL_WORKS.get(
            protocolNumber === null ? number : String(protocolNumber),
          );
    supported = supportedProtocolPrefix({
      leading: leading.slice(0, protocol.index),
      number,
      titleSupported: supported,
    });
    if (
      number === undefined &&
      /^(?:Dodatkov|Prv\p{L}{1,8} dodatkov|Additional Protocol|First Protocol|Protocol to|Protocole additionnel|Zusatzprotokoll|Protocollo addizionale)/iu.test(
        protocol[0],
      )
    ) {
      protocolWork = ECHR_PROTOCOL_WORKS["1"];
    }
    supported = supported && protocolWork !== undefined;
    if (
      /^(?:First|Prv\p{L}{1,8})(?!\p{L})/iu.test(protocol[0]) &&
      protocolWork !== ECHR_PROTOCOL_WORKS["1"]
    ) {
      supported = false;
      contradictoryPrefix = true;
    }
  } else {
    const lastProtocol = unparsedProtocolStart(leading);
    if (lastProtocol !== null) {
      start = leadingStart + lastProtocol;
      protocolTitle = true;
      supported = false;
    }
  }

  const tail = text.slice(end, end + 512);
  const qualifier = conventionQualifier(tail);
  end += qualifier.length;
  let reason = qualifier.reason;
  if (contradictoryPrefix) {
    reason = "contradicted-number";
  }
  if (
    !namedInstrumentTitleEnds(text.slice(end, end + 512)) ||
    hasInstrumentActTitleContinuation(text.slice(end, end + 128))
  ) {
    reason = "instrument-continuation";
  }
  if (qualifier.protocol !== undefined) {
    const qualifiedWork = PROTOCOL_WORKS.get(qualifier.protocol);
    if (qualifiedWork === undefined) {
      reason = "instrument-continuation";
    } else if (
      protocolNumberConflicts(printedProtocolNumber, qualifier.protocol)
    ) {
      reason = "contradicted-number";
    } else if (!parsedProtocolTitle) {
      reason = "instrument-continuation";
    } else {
      protocolWork = qualifiedWork;
      supported = true;
    }
  }
  const work = protocolWork ?? "ets-005";
  if (
    qualifier.series !== undefined &&
    !treatySeriesMatches(qualifier.series, work)
  ) {
    reason = "contradicted-number";
  }
  if (reason !== undefined) {
    return { start, end, status: "unbound", reason };
  }
  const span = { start, end };
  return supported && (!protocolTitle || protocolWork !== undefined)
    ? {
        ...span,
        status: "resolved",
        identity: {
          namespace: "international",
          authority: "coe",
          work: protocolWork ?? "ets-005",
        },
        evidenceSpan: span,
        appliedVersion: { type: "not_stated" },
      }
    : { ...span, status: "unbound", reason: "unsupported-instrument" };
};

const primaryReference = (
  text: string,
  match: RegExpExecArray,
  work: PrimaryWork,
): NamedInstrumentReference => {
  const leadingStart = Math.max(0, match.index - 160);
  const leading = text.slice(leadingStart, match.index);
  const protocol = PROTOCOL_PREFIX.exec(leading);
  const protocolStart = protocol?.index ?? unparsedProtocolStart(leading);
  if (protocolStart !== null) {
    return {
      start: leadingStart + protocolStart,
      end: match.index + match[0].length,
      status: "unbound",
      reason: "instrument-continuation",
    };
  }
  const titleSpan = {
    start: match.index,
    end: match.index + match[0].length,
  };
  const suffix = /^[\t\p{Zs}]{1,16}\((?<year>\d{4})\)/u.exec(
    text.slice(titleSpan.end, titleSpan.end + 32),
  );
  const continuation = conventionQualifier(
    text.slice(titleSpan.end + (suffix?.[0].length ?? 0), titleSpan.end + 512),
  );
  if (continuation.length > 0 || continuation.reason !== undefined) {
    return {
      ...titleSpan,
      end: titleSpan.end + (suffix?.[0].length ?? 0) + continuation.length,
      status: "unbound",
      reason: continuation.reason ?? "instrument-continuation",
    };
  }
  const edition = suffix?.groups?.["year"] ?? null;
  const identity = {
    namespace: "eu",
    kind: "primary",
    work,
    edition,
  } as const;
  const celex = primaryInstrumentEditionCelex(identity);
  const span = {
    start: titleSpan.start,
    end: titleSpan.end + (suffix?.[0].length ?? 0),
  };
  if (edition !== null && celex === null) {
    return { ...span, status: "unbound", reason: "unsupported-edition" };
  }
  return !namedInstrumentTitleEnds(text.slice(span.end, span.end + 512)) ||
    hasInstrumentActTitleContinuation(text.slice(span.end, span.end + 128))
    ? { ...span, status: "unbound", reason: "instrument-continuation" }
    : {
        ...span,
        status: "resolved",
        identity,
        evidenceSpan: titleSpan,
        appliedVersion:
          celex === null
            ? { type: "not_stated" }
            : {
                type: "stated_version",
                amendmentWorkIdentifier: celex,
                evidence: {
                  start: titleSpan.end,
                  end: span.end,
                  kind: "stated_version",
                },
              },
      };
};

export const inspectNamedInstrumentReferences = (
  text: string,
): NamedInstrumentReference[] => {
  const found: NamedInstrumentReference[] = [];
  for (const pattern of CONVENTION_TITLES) {
    for (const match of text.matchAll(pattern)) {
      found.push(conventionReference(text, match));
    }
  }
  for (const { work, patterns } of PRIMARY_TITLES) {
    for (const raw of patterns) {
      for (const match of text.matchAll(titlePattern(raw))) {
        found.push(primaryReference(text, match, work));
      }
    }
  }
  // Explicit titles are indexed before scanning short names; no growing-prefix scan.
  const titles = instrumentSpanIndex(found);
  for (const match of text.matchAll(SHORT_NAME)) {
    const span = { start: match.index, end: match.index + match[0].length };
    if (titles.overlapping(span).length === 0) {
      found.push({
        ...span,
        status: "unbound",
        reason: "definition-binding-unsupported",
      });
    }
  }
  const ordered = found.toSorted((a, b) => a.start - b.start || b.end - a.end);
  const kept: NamedInstrumentReference[] = [];
  let coveredEnd = -1;
  for (const item of ordered) {
    if (item.start >= coveredEnd) {
      kept.push(item);
    }
    coveredEnd = Math.max(coveredEnd, item.end);
  }
  return kept;
};
