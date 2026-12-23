import { Result } from "better-result";

import { isApiDate } from "@stll/api-contract/api-date";
import {
  type CaseLawDecisionRouteParams,
  parseCaseLawDecisionPath,
} from "@stll/api-contract/case-law-decision-route";
import {
  LIBRARY_ANCHOR_MAX_LENGTH,
  LIBRARY_ELI_MAX_LENGTH,
} from "@stll/api-contract/library";
import {
  parseStatutePath,
  type StatuteRouteParams,
} from "@stll/api-contract/statute-route";
import {
  E_SBIRKA_ANCHORS,
  EU_CITATION_ANCHORS,
  statuteAnchorKindPrefix,
} from "@stll/legal-ast/statute-anchor-scheme";
import { parseEuWorkIdentifier } from "@stll/legal-atlas/eu-provision-citations";
import {
  euPathSegment,
  parseEuPathAnchor,
} from "@stll/legal-atlas/eu-provision-path";
import type { AdmittedProvisionJurisdiction } from "@stll/legal-atlas/provision-citation-profile";

import { nationalActFromEli } from "./act-address";

/**
 * What a web address an author wrote says about the law: the act or decision,
 * the day of its wording and the provision. The addresses are the ones people
 * copy from the publishers' sites, data.europa.eu and stella's own reader.
 */

/** The provision part of an address. */
export type AddressedProvision =
  | { type: "whole_act" }
  | { type: "anchor"; anchor: string }
  /** The address names a place in the act that this reading does not know. */
  | { type: "unreadable" };

type AddressedWording = {
  /** The day of the wording the address names, as YYYY-MM-DD. */
  date: string | null;
  provision: AddressedProvision;
};

export type LawAddress =
  /** An act whose stored text can confirm the provision. */
  | ({
      type: "national_act";
      jurisdiction: AdmittedProvisionJurisdiction;
      corpusEli: string;
    } & AddressedWording)
  | ({ type: "eu_act"; eli: string; celex: string | null } & AddressedWording)
  /** An ELI of a publisher whose addresses are not read further. */
  | { type: "other_act"; eli: string }
  | { type: "decision"; ecli: string }
  | ({ type: "reader_act"; route: StatuteRouteParams } & AddressedWording)
  | { type: "reader_decision"; route: CaseLawDecisionRouteParams }
  /** A publisher's or an ELI address that names nothing readable. */
  | { type: "not_understood" }
  /** An ordinary web page. */
  | { type: "web" };

const NOT_UNDERSTOOD = { type: "not_understood" } as const;
const WHOLE_ACT = { type: "whole_act" } as const;
const UNREADABLE = { type: "unreadable" } as const;

const ECLI = /^ECLI:[A-Z]{2}:[A-Z0-9]{1,7}:\d{4}:[A-Z0-9.]{1,25}$/u;

/** Reads `ECLI:EU:…`, with or without the scheme it is linked by (`ecli:`). */
const parseEcli = (raw: string): string | null => {
  const ecli = raw
    .trim()
    .toUpperCase()
    .replace(/^ECLI:(?=ECLI:)/u, "");
  return ECLI.test(ecli) ? ecli : null;
};

const ANCHOR = new RegExp(
  String.raw`^[\p{L}\p{N}][\p{L}\p{N}_.-]{0,${String(LIBRARY_ANCHOR_MAX_LENGTH - 1)}}$`,
  "u",
);

/** The fragment of an address, without a browser's highlighted-text part. */
const provisionFromFragment = (hash: string): AddressedProvision => {
  const fragment = Result.try(() =>
    decodeURIComponent(hash.replace(/^#/u, "").replace(/:~:.*$/u, "")),
  ).unwrapOr(null);
  if (fragment === null) {
    return UNREADABLE;
  }
  if (fragment === "") {
    return WHOLE_ACT;
  }
  return ANCHOR.test(fragment)
    ? { type: "anchor", anchor: fragment }
    : UNREADABLE;
};

/** `2024-07-01` and the compact `20240701` publishers write in a path. */
const calendarDay = (segment: string): string | null => {
  const day = segment.replace(/^(\d{4})(\d{2})(\d{2})$/u, "$1-$2-$3");
  return isApiDate(day) ? day : null;
};

/**
 * The part of an e-Sbírka address below the wording's day: divisions above
 * the section (`cast_1/hlava_2`) are not part of a provision's own anchor.
 */
const E_SBIRKA_TEXT_PREFIX = "dokument/norma/";
/** A provision of an act or of a code's articles opens with one of these. */
const E_SBIRKA_PROVISION_KINDS = (["section", "article"] as const).map(
  (level) => statuteAnchorKindPrefix(E_SBIRKA_ANCHORS, level),
);

const provisionFromPath = (path: string): AddressedProvision => {
  if (path === "") {
    return WHOLE_ACT;
  }
  if (!path.startsWith(E_SBIRKA_TEXT_PREFIX)) {
    return UNREADABLE;
  }
  const steps = path.split("/");
  const first = steps.findIndex((step) =>
    E_SBIRKA_PROVISION_KINDS.some((kind) => step.startsWith(kind)),
  );
  const anchor = steps.slice(first).join(E_SBIRKA_ANCHORS.segmentSeparator);
  return first !== -1 && ANCHOR.test(anchor)
    ? { type: "anchor", anchor }
    : UNREADABLE;
};

const NATIONAL_ACT_PATH =
  /^\/(?:eli\/)?(?<country>cz|sk)\/(?<collection>[a-z]+)\/(?<year>\d{4})\/(?<number>\d+)(?:\/(?<rest>.*))?$/iu;

const nationalAddress = (path: string, hash: string): LawAddress => {
  const { country, collection, year, number, rest } =
    NATIONAL_ACT_PATH.exec(path)?.groups ?? {};
  if (
    country === undefined ||
    collection === undefined ||
    year === undefined ||
    number === undefined
  ) {
    return NOT_UNDERSTOOD;
  }
  const act = nationalActFromEli(
    `eli/${country}/${collection}/${year}/${number}`.toLowerCase(),
  );
  if (act === null) {
    return NOT_UNDERSTOOD;
  }
  const [first = "", ...others] = (rest ?? "").replace(/\/$/u, "").split("/");
  const date = calendarDay(first.replace(/\.html$/u, ""));
  // A wording that is named otherwise than by its day (`vyhlasene_znenie`) is
  // some wording, and not today's.
  if (first !== "" && date === null) {
    return NOT_UNDERSTOOD;
  }
  const inPath = provisionFromPath(others.join("/"));
  const inFragment = provisionFromFragment(hash);
  return {
    type: "national_act",
    jurisdiction: act.jurisdiction,
    corpusEli: act.corpusEli,
    date,
    provision: inFragment.type === "whole_act" ? inPath : inFragment,
  };
};

const EU_ACT_PATH =
  /^\/eli\/(?<kind>reg|dir|dec|treaty)(?<delegation>_del|_impl)?\/(?<work>(?:\d{4}\/[1-9]\d*(?:\(\d+\))?|(?:teu|tfeu|char)_\d{4}))(?:\/(?<rest>.*))?$/u;
/** `#art_6.par_1` as an address writes it, and stella's own `art_6-par_1`. */
const EU_FRAGMENT_STEP_END = /[.-](?=[a-z]+_)/u;
const EU_FORMAT_STEP = /^(?:oj|corrigendum|[a-z]{3}|pdf|pdfa1a|html|xhtml)$/u;
const celexLetterOf = (kind: string): string | undefined => {
  if (kind === "reg") {
    return "R";
  }
  return kind === "dir" ? "L" : undefined;
};

/**
 * The steps an address may spell unlike a stored path, by what they are: the
 * publisher writes `rct_47` for a recital and `pnt_` for every point. How the
 * stored step is spelled is the path owner's to say, from the label.
 */
const EU_ADDRESS_STEPS: ReadonlyMap<string, "point" | "recital"> = new Map([
  ["rct", "recital"],
  ["pnt", "point"],
  ["pt", "point"],
  ["num", "point"],
]);

const storedEuStep = (step: string): string => {
  const at = step.indexOf("_");
  const level = EU_ADDRESS_STEPS.get(step.slice(0, at));
  return level === undefined ? step : euPathSegment(level, step.slice(at + 1));
};

const euProvision = (steps: readonly string[]): AddressedProvision => {
  if (steps.length === 0) {
    return WHOLE_ACT;
  }
  const anchor = steps
    .map(storedEuStep)
    .join(EU_CITATION_ANCHORS.segmentSeparator);
  return Result.isOk(parseEuPathAnchor(anchor))
    ? { type: "anchor", anchor }
    : UNREADABLE;
};

const euFragment = (hash: string): AddressedProvision => {
  const provision = provisionFromFragment(hash);
  if (provision.type !== "anchor") {
    return provision;
  }
  const { anchor: written } = provision;
  return euProvision(written.split(EU_FRAGMENT_STEP_END));
};

const euEliAddress = (path: string, hash: string): LawAddress => {
  const { kind, delegation, work, rest } = EU_ACT_PATH.exec(path)?.groups ?? {};
  if (kind === undefined || work === undefined) {
    return NOT_UNDERSTOOD;
  }
  const steps: string[] = [];
  let date: string | null = null;
  for (const segment of (rest ?? "").split("/")) {
    const day = calendarDay(segment);
    if (day !== null) {
      date = day;
    } else if (segment.includes("_")) {
      steps.push(segment);
    } else if (segment !== "" && !EU_FORMAT_STEP.test(segment)) {
      return NOT_UNDERSTOOD;
    }
  }
  const inPath = euProvision(steps);
  const inFragment = euFragment(hash);
  const [year = "", number = ""] = work.split("/");
  const letter = delegation === undefined ? celexLetterOf(kind) : undefined;
  const identity =
    letter === undefined
      ? null
      : parseEuWorkIdentifier(`3${year}${letter}${number.padStart(4, "0")}`);
  return {
    type: "eu_act",
    eli:
      identity?.eli ??
      `http://data.europa.eu/eli/${kind}${delegation ?? ""}/${work}/oj`,
    celex: identity?.celex ?? null,
    date,
    provision: inFragment.type === "whole_act" ? inPath : inFragment,
  };
};

const CONSOLIDATED_CELEX = /^0(?<work>.+)-(?<day>\d{8})$/u;

const eurLexAddress = (url: URL): LawAddress => {
  const uri = url.searchParams.get("uri");
  if (uri === null) {
    return url.pathname.startsWith("/eli/")
      ? euEliAddress(url.pathname, url.hash)
      : NOT_UNDERSTOOD;
  }
  const ecli = parseEcli(uri);
  if (ecli !== null) {
    return { type: "decision", ecli };
  }
  const celex = uri.replace(/^CELEX:/iu, "").toUpperCase();
  const { work, day } = CONSOLIDATED_CELEX.exec(celex)?.groups ?? {};
  const identity = parseEuWorkIdentifier(
    work === undefined ? celex : `3${work}`,
  );
  const date = day === undefined ? null : calendarDay(day);
  return identity === null || (day !== undefined && date === null)
    ? NOT_UNDERSTOOD
    : {
        type: "eu_act",
        eli: identity.eli,
        celex: identity.celex,
        date,
        provision: euFragment(url.hash),
      };
};

const isHostOf = (host: string, domains: readonly string[]): boolean =>
  domains.some((domain) => host === domain || host.endsWith(`.${domain}`));

const CZECH_HOSTS = ["e-sbirka.cz", "eselpoint.cz"];
const SLOVAK_HOSTS = ["slov-lex.sk"];

const readerAddress = (url: URL): LawAddress => {
  const statute = parseStatutePath(url.pathname);
  if (statute !== null) {
    return {
      type: "reader_act",
      route: statute,
      date: statute.version ?? null,
      provision: provisionFromFragment(url.hash),
    };
  }
  const decision = parseCaseLawDecisionPath(url.pathname);
  if (decision !== null) {
    return { type: "reader_decision", route: decision };
  }
  return url.pathname.startsWith("/law/") ? NOT_UNDERSTOOD : { type: "web" };
};

/**
 * Reads an address an author wrote. Total: every address is a law address, one
 * that cannot be understood, or an ordinary web page.
 */
export const parseLawAddress = (
  raw: string,
  /** The origins stella's own reader is served from. */
  readerOrigins: ReadonlySet<string>,
): LawAddress => {
  if (/^ecli:/iu.test(raw.trim())) {
    const ecli = parseEcli(raw);
    return ecli === null ? NOT_UNDERSTOOD : { type: "decision", ecli };
  }
  const url = Result.try(() => new URL(raw.trim())).unwrapOr(null);
  if (url === null || (url.protocol !== "http:" && url.protocol !== "https:")) {
    return NOT_UNDERSTOOD;
  }
  if (readerOrigins.has(url.origin)) {
    return readerAddress(url);
  }
  const host = url.hostname;
  const path = Result.try(() => decodeURIComponent(url.pathname)).unwrapOr("/");
  if (isHostOf(host, CZECH_HOSTS)) {
    // The reader's own path leaves the country out: `/sb/2012/89`.
    return nationalAddress(
      path.replace(/^\/.*?(?=\/eli\/cz\/)/u, "").replace(/^\/sb\//u, "/cz/sb/"),
      url.hash,
    );
  }
  if (isHostOf(host, SLOVAK_HOSTS)) {
    return nationalAddress(
      path.replace(/^(?:\/[a-z-]+)*(?=\/SK\/)/u, ""),
      url.hash,
    );
  }
  if (host === "data.europa.eu" && path.startsWith("/eli/")) {
    return euEliAddress(path, url.hash);
  }
  if (host === "eur-lex.europa.eu") {
    return eurLexAddress(url);
  }
  const ecli = path.split("/").map(parseEcli).find(Boolean);
  if (ecli !== undefined && ecli !== null) {
    return { type: "decision", ecli };
  }
  return path.startsWith("/eli/")
    ? {
        type: "other_act",
        eli: `${url.origin}${path}`.slice(0, LIBRARY_ELI_MAX_LENGTH),
      }
    : { type: "web" };
};
