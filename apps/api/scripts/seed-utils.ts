/**
 * Shared utilities for seed scripts.
 *
 * Deterministic IDs, user constants, and helpers used by
 * both `seed-dev.ts` and `seed-templates.ts`.
 */

import { panic } from "better-result";

import {
  formatSeedUuid,
  MARKETING_LOCALE_ACCOUNTS,
  PRIMARY_MARKETING_LOCALE,
  seedIdHashInput,
} from "@stll/playwright-tools/marketing-locales";
import { sha256Hex as hashSha256Hex } from "@stll/sha256/bun";

import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId, SafeIdType } from "@/api/lib/branded-types";

// ─── Constants ──────────────────────────────────────────

// The English development firm, which the marketing captures also film.
export const DEFAULT_USER_ID =
  MARKETING_LOCALE_ACCOUNTS[PRIMARY_MARKETING_LOCALE].userId;
export const DEFAULT_ORG_ID = toSafeId<"organization">(
  MARKETING_LOCALE_ACCOUNTS[PRIMARY_MARKETING_LOCALE].organizationId,
);

export const DEFAULT_SEED_COLLEAGUE_COUNT = 3;
export const DEFAULT_TEST_USER_COLLEAGUE_COUNT = 7;
export const MAX_SEED_COLLEAGUE_COUNT = 120;

export type SeedColleague = {
  id: string;
  name: string;
  email: string;
  image: string;
  hourlyRate: number;
};

// Illustrated avatars ship with the web app (apps/web/public/seed-avatars), so
// the content security policy's `img-src 'self'` allows them and the stored
// path stays short in every response that lists members.
const SEED_AVATAR_COUNT = 8;
export const seedAvatar = (index: number): string =>
  `/seed-avatars/${String((index % SEED_AVATAR_COUNT) + 1)}.svg`;

const BASE_SEED_COLLEAGUES: SeedColleague[] = [
  {
    id: "test-user-alice-johnson",
    name: "Alice Johnson",
    email: "alice@stella.dev",
    image: seedAvatar(0),
    hourlyRate: 4500,
  },
  {
    id: "test-user-bob-martinez",
    name: "Bob Martinez",
    email: "bob@stella.dev",
    image: seedAvatar(1),
    hourlyRate: 2500,
  },
  {
    id: "test-user-clara-novak",
    name: "Clara Novak",
    email: "clara@stella.dev",
    image: seedAvatar(2),
    hourlyRate: 4500,
  },
  {
    id: "test-user-david-kim",
    name: "David Kim",
    email: "david@stella.dev",
    image: seedAvatar(3),
    hourlyRate: 6500,
  },
  {
    id: "test-user-eva-schmidt",
    name: "Eva Schmidt",
    email: "eva@stella.dev",
    image: seedAvatar(4),
    hourlyRate: 3500,
  },
  {
    id: "test-user-frank-horvat",
    name: "Frank Horvát",
    email: "frank@stella.dev",
    image: seedAvatar(5),
    hourlyRate: 2500,
  },
  {
    id: "test-user-greta-jones",
    name: "Greta Jones",
    email: "greta@stella.dev",
    image: seedAvatar(6),
    hourlyRate: 5500,
  },
];

const GENERATED_FIRST_NAMES = [
  "Ava",
  "Liam",
  "Nora",
  "Ethan",
  "Mila",
  "Noah",
  "Ivy",
  "Leo",
  "Ruby",
  "Mason",
  "Zoe",
  "Owen",
  "Luna",
  "Finn",
  "Clara",
  "Jude",
  "Elsa",
  "Theo",
  "Maya",
  "Hugo",
] as const;

const GENERATED_LAST_NAMES = [
  "Carter",
  "Bennett",
  "Foster",
  "Hayes",
  "Turner",
  "Parker",
  "Brooks",
  "Morris",
  "Reed",
  "Bailey",
] as const;

const GENERATED_HOURLY_RATES = [2500, 3500, 4500, 5500, 6500] as const;

const getGeneratedSeedColleague = (index: number): SeedColleague => {
  const firstName = GENERATED_FIRST_NAMES[index % GENERATED_FIRST_NAMES.length];
  const lastName =
    GENERATED_LAST_NAMES[
      Math.floor(index / GENERATED_FIRST_NAMES.length) %
        GENERATED_LAST_NAMES.length
    ];

  if (!firstName || !lastName) {
    panic(`Seed data: generated colleague name missing at ${index}`);
  }

  const ordinal = String(index + 1).padStart(3, "0");
  const slug = `${firstName.toLowerCase()}-${lastName.toLowerCase()}-${ordinal}`;

  return {
    id: `test-user-${slug}`,
    name: `${firstName} ${lastName}`,
    email: `${firstName.toLowerCase()}.${lastName.toLowerCase()}.${ordinal}@stella.dev`,
    image: seedAvatar(BASE_SEED_COLLEAGUES.length + index),
    hourlyRate:
      GENERATED_HOURLY_RATES[index % GENERATED_HOURLY_RATES.length] ?? 4000,
  };
};

const GENERATED_SEED_COLLEAGUES = Array.from({
  length: MAX_SEED_COLLEAGUE_COUNT - BASE_SEED_COLLEAGUES.length,
}).map((_, index) => getGeneratedSeedColleague(index));

const SEED_COLLEAGUES: readonly SeedColleague[] = [
  ...BASE_SEED_COLLEAGUES,
  ...GENERATED_SEED_COLLEAGUES,
];

export const getSeedColleagues = (
  colleagueCount: number,
): readonly SeedColleague[] => {
  if (colleagueCount > SEED_COLLEAGUES.length) {
    panic(
      `Seed data: requested ${colleagueCount} colleagues but only ${SEED_COLLEAGUES.length} are available`,
    );
  }

  return SEED_COLLEAGUES.slice(0, colleagueCount);
};

export const ALL_TEST_USER_IDS = [
  DEFAULT_USER_ID,
  ...getSeedColleagues(DEFAULT_TEST_USER_COLLEAGUE_COUNT).map(
    (colleague) => colleague.id,
  ),
];

export const pickAuthor = (
  userIds: readonly string[],
  index: number,
): string => {
  const id = userIds[index % userIds.length];
  if (!id) {
    panic("Empty seed user list");
  }
  return id;
};

// ─── Deterministic ID generator ─────────────────────────

/** What a seed run's ids are scoped by: the CLI's explicit namespace or target organization. */
type SeedIdScope = {
  namespace: string | undefined;
  organizationId: string | undefined;
};

const seedIdNamespace = ({ namespace, organizationId }: SeedIdScope) => {
  const explicitNamespace = namespace?.trim();
  if (explicitNamespace) {
    return explicitNamespace;
  }
  const explicitOrgId = organizationId?.trim();
  if (explicitOrgId && explicitOrgId !== DEFAULT_ORG_ID) {
    return `org:${explicitOrgId}`;
  }
  return "";
};

/** A seed id from its run's scope and its label; reads no environment. */
export const seedIdFor = <T extends SafeIdType = never>(
  scope: SeedIdScope,
  label: string,
): SafeId<T> =>
  toSafeId<T>(
    formatSeedUuid(
      hashSha256Hex(seedIdHashInput(seedIdNamespace(scope), label)),
    ),
  );

/** A seed id in the scope the seed CLI was started with. */
export const seedId = <T extends SafeIdType = never>(
  label: string,
): SafeId<T> =>
  seedIdFor<T>(
    {
      namespace: process.env["STELLA_SEED_ID_NAMESPACE"],
      organizationId: process.env["STELLA_SEED_ORG_ID"],
    },
    label,
  );

/**
 * Id of a row every organization shares (the case-law corpus). Never
 * namespaced: each locale firm's run must resolve the rows the primary run
 * wrote.
 */
export const globalSeedId = <T extends SafeIdType = never>(
  label: string,
): SafeId<T> =>
  toSafeId<T>(formatSeedUuid(hashSha256Hex(seedIdHashInput("", label))));

/** Safe array access for seed data (panics on out-of-bounds). */
export const at = <T>(arr: readonly T[], i: number): T => {
  const item = arr[i];
  if (item === undefined) {
    panic(`Seed data: index ${i} out of bounds`);
  }
  return item;
};

export const seedFileIdentity = (bytes: Uint8Array) => ({
  sha256Hex: hashSha256Hex(bytes),
  sizeBytes: bytes.byteLength,
});

type SeedMemberIdOptions = {
  organizationId: string;
  userId: string;
};

export const seedMemberId = ({ organizationId, userId }: SeedMemberIdOptions) =>
  `seed-member-${hashSha256Hex(`${organizationId}:${userId}`).slice(0, 24)}`;
