import { panic } from "better-result";

import {
  hungarianDesignationWorkEli,
  readHungarianActCitations,
} from "@stll/api-contract/magyar-kozlony-designation";
import type { PolishActMention } from "@stll/api-contract/statute-identity";
import {
  polishActWorkEli,
  readPolishActAddress,
  readPolishActs,
} from "@stll/api-contract/statute-identity";
import {
  STATUTE_ELI_PUBLISHER_ORIGINS,
  STATUTE_WORK_URN_PREFIXES,
} from "@stll/api-contract/statute-work-identifier";

import { locateGazetteCitations } from "./provision-citation-grammars";
import {
  isConcurrentUsCodeSection,
  readUsCodeCitations,
  usCodeWorkEli,
} from "./us-code-citations";
import { readUsStatuteAddress } from "./us-statute-address";

// A code abbreviation passed as an identifier names the code in force now,
// the latest reading the alias table holds.
const LATEST_READING = "9999-12-31";

/**
 * The works US code citations name, each section being one. Null marks a
 * citation that names no single work: a range, a list the reader could not
 * place, or a number the Code prints on two sections.
 */
const usCodeWorks = (text: string): (string | null)[] => {
  const { citations, ranges, refused, undecided, unproven } =
    readUsCodeCitations(text);
  const unplaced = ranges + refused + undecided + unproven > 0 ? [null] : [];
  return [
    ...unplaced,
    ...citations.map(({ start, end, openEnded, work }) =>
      start !== 0 ||
      end !== text.length ||
      openEnded ||
      isConcurrentUsCodeSection(work)
        ? null
        : usCodeWorkEli(work),
    ),
  ];
};

const gazetteCitedWorks = (mentions: readonly PolishActMention[]): string[] =>
  mentions.some(({ namedBy }) => namedBy.includes("gazette"))
    ? mentions.map(({ act }) => polishActWorkEli(act))
    : [];

/**
 * The works a Polish gazette citation names, with every code named beside it.
 * Null marks a citation whose text may name an act that was not read. A code
 * alone is no identifier here: the input states no country, and other
 * countries write the same initials.
 */
const polishWorks = (text: string): (string | null)[] => {
  const reading = readPolishActs(text);
  switch (reading.type) {
    case "none":
      return [];
    case "one":
      return gazetteCitedWorks([reading.mention]);
    case "several":
      return gazetteCitedWorks(reading.mentions);
    case "unread": {
      const works = gazetteCitedWorks(reading.mentions);
      return works.length === 0 ? [] : [null, ...works];
    }
    default:
      reading satisfies never;
      return panic("Unhandled Polish act reading");
  }
};

/**
 * A citation names one work, and the grammars already know which identifier
 * it is: a gazette number ("89/2012 Sb.", "zákon č. 89/2012 Sb.") its ELI, a
 * Hungarian designation ("2013. évi V. törvény") its Magyar Közlöny URN, a
 * Polish gazette position ("Dz. U. z 1964 r. Nr 16, poz. 93") its ELI, a US
 * code citation ("42 U.S.C. § 1983") its section's address. A text naming
 * several works, or none, is not one identifier.
 */
const workOfCitation = (text: string): string | undefined => {
  // Every grammar reads the whole text: a Czech number beside a Hungarian
  // designation names two works, not the first one found.
  const works = [
    ...locateGazetteCitations(text).map(({ eli }) => eli),
    ...readHungarianActCitations(text, LATEST_READING).map(
      hungarianDesignationWorkEli,
    ),
    ...polishWorks(text),
    ...usCodeWorks(text),
  ];
  const [work, ...others] = works;
  return others.length > 0 || work === null ? undefined : work;
};

/** A work address whose publisher does not spell it as a national ELI. */
const readWorkAddress = (text: string): string | undefined => {
  const act = readPolishActAddress(text);
  return act === null ? readUsStatuteAddress(text) : polishActWorkEli(act);
};

/**
 * The readers the shared agent-input kinds need from this server: which
 * publisher serves an ELI, which URNs and addresses name works of publishers
 * without one, and how a citation names a work. Every dispatch surface passes the same
 * object, so an identifier reads the same on MCP, the CLI and chat.
 */
export const MCP_AGENT_INPUT_READERS = {
  eli: {
    hosts: STATUTE_ELI_PUBLISHER_ORIGINS,
    urnPrefixes: STATUTE_WORK_URN_PREFIXES,
    readAddress: readWorkAddress,
    readCitation: workOfCitation,
    hint: "Pass the eli a search_legislation result returned.",
  },
};
