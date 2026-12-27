import { panic } from "better-result";

/**
 * The icons a skill can carry, in the groups a person picks them from. A closed
 * set, stored by name and drawn from one total map per app, so a skill looks
 * the same wherever it appears. No icon here stands for a matter, a document
 * or a part of stella, and no two look alike at 16 pixels.
 */
export const SKILL_ICON_GROUPS = {
  contracts: [
    "contract",
    "lease",
    "property",
    "negotiation",
    "construction",
    "insurance",
    "consumer",
    "procurement",
    "transport",
    "shipping",
  ],
  disputes: [
    "court",
    "argument",
    "evidence",
    "hearing",
    "arbitration",
    "enforcement",
    "criminal",
    "accident",
    "strategy",
    "timeline",
  ],
  company: [
    "company",
    "money",
    "tax",
    "merger",
    "banking",
    "investment",
    "insolvency",
    "trademark",
    "invention",
    "advertising",
  ],
  people: [
    "employment",
    "family",
    "inheritance",
    "notary",
    "immigration",
    "health",
    "education",
    "sport",
  ],
  public: [
    "privacy",
    "technology",
    "environment",
    "planning",
    "energy",
    "security",
    "media",
    "medicine",
    "agriculture",
    "aviation",
  ],
  work: [
    "letter",
    "summary",
    "checklist",
    "compare",
    "risk",
    "research",
    "deadline",
    "translation",
    "calculation",
    "meeting",
    "redaction",
    "presentation",
    "cap",
  ],
} as const;

export type SkillIconGroup = keyof typeof SKILL_ICON_GROUPS;

export type SkillIconName = (typeof SKILL_ICON_GROUPS)[SkillIconGroup][number];

export const SKILL_ICONS = [
  ...SKILL_ICON_GROUPS.contracts,
  ...SKILL_ICON_GROUPS.disputes,
  ...SKILL_ICON_GROUPS.company,
  ...SKILL_ICON_GROUPS.people,
  ...SKILL_ICON_GROUPS.public,
  ...SKILL_ICON_GROUPS.work,
] as const satisfies readonly SkillIconName[];

/** What a skill carries until someone picks: the sign of skills as a kind. */
export const DEFAULT_SKILL_ICON = "cap" satisfies SkillIconName;

/** The sign of a skill stella brings itself: always its own, never the common one. */
export type FixedSkillIconName = Exclude<
  SkillIconName,
  typeof DEFAULT_SKILL_ICON
>;

export const isFixedSkillIcon = (value: unknown): value is FixedSkillIconName =>
  isSkillIcon(value) && value !== DEFAULT_SKILL_ICON;

export const isSkillIcon = (value: unknown): value is SkillIconName =>
  SKILL_ICONS.some((icon) => icon === value);

/** The sign a catalogue skill names for itself, checked against the set. */
export const catalogueSkillIcon = ({
  skillIcon,
  slug,
}: {
  skillIcon: string;
  slug: string;
}): FixedSkillIconName =>
  isFixedSkillIcon(skillIcon)
    ? skillIcon
    : panic(`Catalogue skill ${slug} has no icon of its own`);
