import type { Result } from "better-result";
import { panic } from "better-result";

import type { CaseLawDecisionRouteParams } from "@stll/api-contract/case-law-decision-route";
import type {
  LibraryCitationResolutionReason,
  LibraryCitationResolutionStatus,
  LibraryCitationTargetKind,
  LibraryStoredResolutionReason,
  LibraryTemporalBasis,
} from "@stll/api-contract/library";
import type { StatuteRouteParams } from "@stll/api-contract/statute-route";
import {
  euProvisionAnchor,
  parseEuProvisionReference,
} from "@stll/legal-atlas/eu-provision-citations";
import { ADMITTED_PROVISION_PROFILES } from "@stll/legal-atlas/provision-citation-profiles";
import { resolveProvisionCitation } from "@stll/legal-atlas/provision-citation-resolve";
import { type Temporal, todayFor } from "@stll/time";

import { nationalActFromEli, normalizeLibraryEli } from "./act-address";
import type { LawDay } from "./book-front-matter";
import type { CitedAct, CitedActs } from "./cited-acts";
import {
  type AddressedProvision,
  type LawAddress,
  parseLawAddress,
} from "./law-address";
import type { StatedLink } from "./markdown-book";

/**
 * The links to the law a book's author stated. A stated link is never replaced
 * by a guess: it ends with the target it names, or with why that target could
 * not be opened. The import and the check before it both answer from here.
 */

/** An address only the corpus can say the act or decision of. */
export type CorpusNamedLaw =
  | { type: "decision"; ecli: string }
  | { type: "reader_act"; route: StatuteRouteParams }
  | { type: "reader_decision"; route: CaseLawDecisionRouteParams };

export type HeldLaw =
  /** `date` is set where the address names one wording of the act. */
  | { type: "act"; eli: string; date: string | null }
  | { type: "decision"; decisionId: string };

export const corpusNamedLawKey = (law: CorpusNamedLaw): string => {
  switch (law.type) {
    case "decision":
      return law.ecli;
    case "reader_act":
      return JSON.stringify(["act", law.route.country, law.route.slug]);
    case "reader_decision":
      return JSON.stringify([
        "decision",
        law.route.country,
        law.route.language ?? null,
        law.route.slug,
      ]);
    default:
      law satisfies never;
      return panic("Unhandled law");
  }
};

/** What the corpus holds of the named laws, by `corpusNamedLawKey`. */
export type HeldLawReader = (
  laws: readonly CorpusNamedLaw[],
) => Promise<Result<ReadonlyMap<string, HeldLaw>, unknown>>;

/** The wording a link means: its own day, else the book's. */
type StatedWording = { citedOn: string; temporalBasis: LibraryTemporalBasis };

/**
 * The wording a book's undated links mean: the edition's day, else today's, or
 * null where the author states a day that cannot be read.
 */
export type BookWording = StatedWording | null;

type BookWordingOptions = {
  editorialCutoffDate: string | null;
  lawDay: LawDay["type"];
  now: Temporal.Instant;
};

export const bookWordingOf = ({
  editorialCutoffDate,
  lawDay,
  now,
}: BookWordingOptions): BookWording => {
  if (editorialCutoffDate !== null) {
    return { citedOn: editorialCutoffDate, temporalBasis: "editorial_cutoff" };
  }
  return lawDay === "unreadable"
    ? null
    : { citedOn: citationDay(null, now), temporalBasis: "unknown" };
};

/**
 * The day a revision's citations are read for: the edition's cutoff, or the
 * day they were extracted where the edition states none.
 */
export const citationDay = (
  editorialCutoffDate: string | null,
  extractedAt: Temporal.Instant,
): string =>
  editorialCutoffDate ?? todayFor("Europe/Prague", extractedAt).toString();

type StatedLaw =
  | ({
      type: "national_act";
      act: CitedAct;
      provision: AddressedProvision;
    } & StatedWording)
  | ({
      type: "eu_act";
      eli: string;
      celex: string | null;
      provision: AddressedProvision;
    } & StatedWording)
  | { type: "other_act"; eli: string }
  /** A readable address of an act whose wording cannot be told. */
  | {
      type: "undated_act";
      eli: string;
      jurisdiction: string;
      celex: string | null;
      provision: AddressedProvision;
    }
  | { type: "decision"; decisionId: string; ecli: string | null }
  | { type: "missing_decision"; ecli: string | null }
  | {
      type: "missing";
      reason: "act_not_held" | "address_not_understood" | "reference_not_found";
    };

export type LocatedStatedLink = {
  link: StatedLink;
  law: StatedLaw;
};

export type StatedTargetFields = {
  targetKind: LibraryCitationTargetKind;
  resolutionStatus: LibraryCitationResolutionStatus;
  /** Why the target is not confirmed, or null where it is. */
  resolutionReason: LibraryCitationResolutionReason | null;
  targetJurisdiction: string | null;
  targetEli: string | null;
  targetProvisionAnchor: string | null;
  targetDecisionId: string | null;
  targetReferenceLabel: string | null;
  statedAddress: string | null;
  appliedOn: string | null;
  temporalBasis: LibraryTemporalBasis;
};

const addressOf = ({ target }: StatedLink): string | null =>
  target.type === "unlisted_reference" ? null : target.address;

const locatorOf = ({ target }: StatedLink): string | null =>
  target.type === "reference" ? target.locator : null;

/** The provision `§ 13 odst. 1` beside a key names in the act of the key. */
const provisionFromLocator = (
  locator: string,
  law: Extract<LawAddress, { type: "eu_act" | "national_act" }>,
  citedOn: string,
): AddressedProvision => {
  if (law.type === "eu_act") {
    const reference = parseEuProvisionReference(locator);
    return reference === null
      ? { type: "unreadable" }
      : { type: "anchor", anchor: euProvisionAnchor(reference) };
  }
  const { suffix } =
    nationalActFromEli(law.corpusEli) ?? panic("A read act has no name");
  const resolved = resolveProvisionCitation({
    text: `${locator} ${suffix}`,
    profile: ADMITTED_PROVISION_PROFILES[law.jurisdiction],
    citedOn,
    context: "prose",
  });
  return resolved.status === "resolved"
    ? { type: "anchor", anchor: resolved.anchor }
    : { type: "unreadable" };
};

/** How a locator is read depends on the day, so none is read without one. */
const UNPLACED = {
  type: "unreadable",
} as const satisfies AddressedProvision;

type StatedLawOptions = {
  link: StatedLink;
  address: LawAddress;
  heldLaws: ReadonlyMap<string, HeldLaw>;
  bookWording: BookWording;
};

const statedLawOf = ({
  link,
  address,
  heldLaws,
  bookWording,
}: StatedLawOptions): StatedLaw => {
  switch (address.type) {
    case "national_act":
    case "eu_act": {
      const wording: BookWording =
        address.date === null
          ? bookWording
          : { citedOn: address.date, temporalBasis: "explicit_version" };
      const locator = locatorOf(link);
      if (wording === null) {
        return {
          type: "undated_act",
          eli: address.type === "eu_act" ? address.eli : address.corpusEli,
          jurisdiction: address.type === "eu_act" ? "EU" : address.jurisdiction,
          celex: address.type === "eu_act" ? address.celex : null,
          provision: locator === null ? address.provision : UNPLACED,
        };
      }
      const provision =
        locator === null
          ? address.provision
          : provisionFromLocator(locator, address, wording.citedOn);
      return address.type === "national_act"
        ? {
            type: "national_act",
            act: {
              eli: address.corpusEli,
              jurisdiction: address.jurisdiction,
              citedOn: wording.citedOn,
            },
            provision,
            ...wording,
          }
        : {
            type: "eu_act",
            eli: address.eli,
            celex: address.celex,
            provision,
            ...wording,
          };
    }
    case "other_act":
      return address;
    case "decision": {
      const held = heldLaws.get(corpusNamedLawKey(address));
      return held?.type === "decision"
        ? {
            type: "decision",
            decisionId: held.decisionId,
            ecli: address.ecli,
          }
        : { type: "missing_decision", ecli: address.ecli };
    }
    case "reader_decision": {
      const held = heldLaws.get(corpusNamedLawKey(address));
      return held?.type === "decision"
        ? { type: "decision", decisionId: held.decisionId, ecli: null }
        : { type: "missing_decision", ecli: null };
    }
    case "reader_act": {
      const held = heldLaws.get(corpusNamedLawKey(address));
      if (held?.type !== "act") {
        return { type: "missing", reason: "act_not_held" };
      }
      const act = parseLawAddress(held.eli, new Set());
      if (act.type !== "national_act" && act.type !== "eu_act") {
        return { type: "other_act", eli: held.eli };
      }
      return statedLawOf({
        link,
        address: {
          ...act,
          date: address.date ?? held.date,
          provision: address.provision,
        },
        heldLaws,
        bookWording,
      });
    }
    case "not_understood":
    case "web":
      return { type: "missing", reason: "address_not_understood" };
    default:
      address satisfies never;
      return panic("Unhandled law address");
  }
};

export type WordedLink = { link: StatedLink; bookWording: BookWording };

type LocateStatedLinksOptions = {
  links: readonly WordedLink[];
  readerOrigins: ReadonlySet<string>;
  readHeldLaws: HeldLawReader;
};

/** The law each stated link names. An error means the corpus did not answer. */
export const locateStatedLinks = async ({
  links,
  readerOrigins,
  readHeldLaws,
}: LocateStatedLinksOptions): Promise<Result<LocatedStatedLink[], unknown>> => {
  const addressed = links.map(({ link, bookWording }) => {
    const address = addressOf(link);
    return {
      link,
      bookWording,
      address:
        address === null ? null : parseLawAddress(address, readerOrigins),
    };
  });
  const named = new Map<string, CorpusNamedLaw>();
  for (const { address } of addressed) {
    if (
      address?.type === "decision" ||
      address?.type === "reader_act" ||
      address?.type === "reader_decision"
    ) {
      named.set(corpusNamedLawKey(address), address);
    }
  }
  const heldLaws = await readHeldLaws([...named.values()]);
  return heldLaws.map((held) =>
    addressed.map(({ link, bookWording, address }) => {
      if (address !== null) {
        return {
          link,
          law: statedLawOf({ link, address, heldLaws: held, bookWording }),
        };
      }
      return {
        link,
        law: {
          type: "missing",
          reason:
            link.target.type === "unlisted_reference"
              ? "reference_not_found"
              : "address_not_understood",
        },
      };
    }),
  );
};

/** The acts whose wording says whether the links' provisions exist. */
export const actsOfStatedLinks = (
  located: readonly LocatedStatedLink[],
): CitedAct[] =>
  located.flatMap(({ law }) => (law.type === "national_act" ? [law.act] : []));

type Confirmation = Pick<
  StatedTargetFields,
  "resolutionReason" | "resolutionStatus"
>;

const CONFIRMED: Confirmation = {
  resolutionStatus: "resolved",
  resolutionReason: null,
};

const unconfirmed = (
  resolutionReason: LibraryCitationResolutionReason,
): Confirmation => ({ resolutionStatus: "unresolved", resolutionReason });

const confirmationOf = (
  { act, provision }: Extract<StatedLaw, { type: "national_act" }>,
  citedActs: CitedActs,
): Confirmation => {
  const provisions = citedActs.provisionsOf(act);
  switch (provisions.type) {
    case "not_held":
      return unconfirmed("act_not_held");
    case "no_text_on_date":
      return unconfirmed("no_text_on_date");
    case "unreadable":
    case "provisions":
      break;
    default:
      provisions satisfies never;
      return panic("Unhandled act provisions");
  }
  if (provision.type === "unreadable") {
    return unconfirmed("address_not_understood");
  }
  if (provision.type === "whole_act") {
    return CONFIRMED;
  }
  if (provisions.type === "unreadable") {
    return unconfirmed("not_checked");
  }
  if (provisions.anchors.has(provision.anchor)) {
    return CONFIRMED;
  }
  return unconfirmed(
    provisions.absenceOf(provision.anchor) === "absent"
      ? "provision_not_found"
      : "not_checked",
  );
};

const NO_TARGET = {
  targetJurisdiction: null,
  targetEli: null,
  targetProvisionAnchor: null,
  targetDecisionId: null,
  targetReferenceLabel: null,
  appliedOn: null,
  temporalBasis: "unknown",
} as const satisfies Partial<StatedTargetFields>;

const anchorOf = (provision: AddressedProvision): string | null =>
  provision.type === "anchor" ? provision.anchor : null;

export type StatedLinkCounts = {
  stated: number;
  found: number;
  /** Links to law this deployment holds no text of, such as EU acts. */
  notChecked: number;
  notFound: number;
};

/** How many links became what, from why each is unconfirmed. */
export const countStatedLinks = (
  reasons: readonly (LibraryStoredResolutionReason | null)[],
): StatedLinkCounts => {
  const found = reasons.filter((reason) => reason === null).length;
  const notChecked = reasons.filter(
    (reason) => reason === "not_checked",
  ).length;
  return {
    stated: reasons.length,
    found,
    notChecked,
    notFound: reasons.length - found - notChecked,
  };
};

/** What a stated link is stored and reported as. */
export const statedTargetFields = (
  { link, law }: LocatedStatedLink,
  citedActs: CitedActs,
): StatedTargetFields => {
  const statedAddress = addressOf(link);
  switch (law.type) {
    case "national_act":
      return {
        ...NO_TARGET,
        ...confirmationOf(law, citedActs),
        targetKind: "statute_provision",
        targetJurisdiction: law.act.jurisdiction,
        targetEli: normalizeLibraryEli(law.act.eli),
        targetProvisionAnchor: anchorOf(law.provision),
        appliedOn: law.citedOn,
        temporalBasis: law.temporalBasis,
        statedAddress,
      };
    // The publisher's page answers for these, not a text held here.
    case "eu_act":
      return {
        ...NO_TARGET,
        ...(law.provision.type === "unreadable"
          ? unconfirmed("address_not_understood")
          : { resolutionStatus: "resolved", resolutionReason: "not_checked" }),
        targetKind: "statute_provision",
        targetJurisdiction: "EU",
        targetEli: normalizeLibraryEli(law.eli),
        targetProvisionAnchor: anchorOf(law.provision),
        targetReferenceLabel: law.celex,
        appliedOn: law.citedOn,
        temporalBasis: law.temporalBasis,
        statedAddress,
      };
    case "undated_act":
      return {
        ...NO_TARGET,
        ...unconfirmed("not_checked"),
        targetKind: "statute_provision",
        targetJurisdiction: law.jurisdiction,
        targetEli: normalizeLibraryEli(law.eli),
        targetProvisionAnchor: anchorOf(law.provision),
        targetReferenceLabel: law.celex,
        statedAddress,
      };
    case "other_act":
      return {
        ...NO_TARGET,
        ...unconfirmed("not_checked"),
        targetKind: "statute_provision",
        targetEli: normalizeLibraryEli(law.eli),
        statedAddress,
      };
    case "decision":
      return {
        ...NO_TARGET,
        ...CONFIRMED,
        targetKind: "case_law_decision",
        targetDecisionId: law.decisionId,
        targetReferenceLabel: law.ecli,
        statedAddress,
      };
    case "missing_decision":
      return {
        ...NO_TARGET,
        ...unconfirmed("decision_not_held"),
        targetKind: "case_law_decision",
        targetReferenceLabel: law.ecli,
        statedAddress,
      };
    case "missing":
      return {
        ...NO_TARGET,
        ...unconfirmed(law.reason),
        targetKind: "statute_provision",
        statedAddress,
      };
    default:
      law satisfies never;
      return panic("Unhandled stated law");
  }
};
