import type { AppliedProvisionVersion } from "@stll/api-contract/provision-applied-version";

import {
  ECHR_PROTOCOL_WORKS,
  type EuOrInternationalInstrumentIdentity,
  primaryInstrumentEditionCelex,
} from "./instrument-provision-reference";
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
          | "unsupported-edition";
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
  String.raw`European Convention on Human Rights`,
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
  Protoko(?:ł|łu) (?:nr (?<pl>\d{1,2}(?:bis)?|[IVX]{1,5}) )?do
))$`
    .replaceAll(/\n\s*/gu, "")
    .replaceAll(" ", () => GAP)
    .replaceAll("’", "[’']"),
  "iu",
);

const PROTOCOL_WORD =
  /(?<!\p{L})(?:protokol\p{L}{0,6}|protocol(?:lo)?|protocole|Zusatzprotokoll|jegyzőkönyv\p{L}{0,12})(?!\p{L})/giu;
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

const overlap = (left: Span, right: Span): boolean =>
  left.start < right.end && right.start < left.end;

/** No definitions or document context are consulted: direct names only. */
const conventionReference = (
  text: string,
  match: RegExpExecArray,
): NamedInstrumentReference => {
  let start = match.index;
  const end = start + match[0].length;
  const leadingStart = Math.max(0, start - 160);
  const leading = text.slice(leadingStart, start);
  const protocol = PROTOCOL_PREFIX.exec(leading);
  let supported = !hasInstrumentActTitleContinuation(
    text.slice(end, end + 128),
  );
  let protocolTitle = false;
  let protocolWork:
    (typeof ECHR_PROTOCOL_WORKS)[keyof typeof ECHR_PROTOCOL_WORKS] | undefined;
  if (protocol !== null) {
    start = leadingStart + protocol.index;
    protocolTitle = true;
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
    protocolWork =
      number === undefined
        ? undefined
        : PROTOCOL_WORKS.get(
            protocolNumber === null ? number : String(protocolNumber),
          );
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
    }
  } else {
    const lastProtocol = [...leading.matchAll(PROTOCOL_WORD)].at(-1);
    if (
      lastProtocol !== undefined &&
      !/[.;!?\r\n]/u.test(
        leading
          .slice(lastProtocol.index + lastProtocol[0].length)
          .replace(/(?:No|Nr|č|n)\./giu, ""),
      )
    ) {
      // An unparsed protocol qualification must not fall through to its parent.
      start = leadingStart + lastProtocol.index;
      protocolTitle = true;
      supported = false;
    }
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
  const titleSpan = {
    start: match.index,
    end: match.index + match[0].length,
  };
  const suffix = /^[\t\p{Zs}]{1,16}\((?<year>\d{4})\)/u.exec(
    text.slice(titleSpan.end, titleSpan.end + 32),
  );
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
  return hasInstrumentActTitleContinuation(text.slice(span.end, span.end + 128))
    ? { ...span, status: "unbound", reason: "unsupported-instrument" }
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
  // Only an unsupported short-name occurrence is exposed; never an inferred identity.
  for (const match of text.matchAll(SHORT_NAME)) {
    const span = { start: match.index, end: match.index + match[0].length };
    if (!found.some((item) => overlap(item, span))) {
      found.push({
        ...span,
        status: "unbound",
        reason: "definition-binding-unsupported",
      });
    }
  }
  const ordered = found.toSorted((a, b) => a.start - b.start || b.end - a.end);
  return ordered.filter(
    (item, index) =>
      !ordered.slice(0, index).some((prior) => overlap(prior, item)),
  );
};
