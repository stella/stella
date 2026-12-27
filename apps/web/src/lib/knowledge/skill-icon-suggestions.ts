import { DEFAULT_SKILL_ICON, SKILL_ICONS } from "@stll/api-contract/skill-icon";
import type { SkillIconName } from "@stll/api-contract/skill-icon";
import { foldSearchMatchText } from "@stll/text-normalize";

import { SKILL_ICON_WORDS } from "@/lib/knowledge/skill-icon-words";

const SUGGESTED_ICONS = 5;

/** A word in the name says more than one in the description. */
const NAME_WEIGHT = 3;

/** The longest ending an inflected form adds to a word. */
const LONGEST_ENDING = 3;

/** Shorter words stand only for themselves, or "tax" would find "taxi". */
const SHORTEST_STEM = 4;

/** The article and the particles Arabic writes onto a word. */
const ARABIC_PREFIX = /^(?:و?(?:ال|بال|لل|كال))(?=\p{L}{2})/u;

const wordsOf = (text: string): string[] =>
  foldSearchMatchText(text)
    .split(/[^\p{L}\p{N}&]+/u)
    .filter((word) => word !== "")
    .map((word) => word.replace(ARABIC_PREFIX, ""));

const isFormOf = (word: string, stem: string): boolean =>
  word === stem ||
  (stem.length >= SHORTEST_STEM &&
    word.startsWith(stem) &&
    word.length - stem.length <= LONGEST_ENDING);

/** How many places of the text one of the phrases names, each counted once. */
const placesNamed = (
  text: readonly string[],
  phrases: readonly (readonly string[])[],
): number =>
  text.filter((_, start) =>
    phrases.some((phrase) =>
      phrase.every((stem, offset) => {
        const word = text[start + offset];
        return word !== undefined && isFormOf(word, stem);
      }),
    ),
  ).length;

/** The words an icon is searched by, in every language. */
export function skillIconSearchWords(icon: SkillIconName): readonly string[] {
  return icon === DEFAULT_SKILL_ICON
    ? []
    : Object.values<readonly string[]>(SKILL_ICON_WORDS[icon]).flat();
}

type IconPhrases = {
  icon: SkillIconName;
  phrases: readonly (readonly string[])[];
};

const ICON_PHRASES: readonly IconPhrases[] = SKILL_ICONS.map((icon) => ({
  icon,
  phrases: skillIconSearchWords(icon).map(wordsOf),
}));

/** "Lease contract" is about the lease: the general icon gives way on a tie. */
const yields = (icon: SkillIconName): number => (icon === "contract" ? 1 : 0);

type SkillText = { description: string; name: string };

/**
 * The icons that fit what a skill says about itself, best first. Decided on
 * the device from the icons' own words: no request, no AI. Empty when nothing
 * fits, never filled up.
 */
export const suggestSkillIcons = ({
  description,
  name,
}: SkillText): SkillIconName[] => {
  const nameWords = wordsOf(name);
  const descriptionWords = wordsOf(description);
  return ICON_PHRASES.map(({ icon, phrases }) => ({
    icon,
    score:
      placesNamed(nameWords, phrases) * NAME_WEIGHT +
      placesNamed(descriptionWords, phrases),
  }))
    .filter(({ score }) => score > 0)
    .toSorted((a, b) => b.score - a.score || yields(a.icon) - yields(b.icon))
    .slice(0, SUGGESTED_ICONS)
    .map(({ icon }) => icon);
};
