import type { SelfServeFeatureId } from "@stll/api-contract/feature-enrolments";
import { memberHasPermissions } from "@stll/permissions";
import { foldSearchMatchText } from "@stll/text-normalize";

import { rankBySearchQuery } from "@/i18n/search-rank.logic";
import type { Role } from "@/lib/auth-client";
import type { PracticeJurisdiction } from "@/lib/jurisdictions";
import { isBillingSettingsAccessible } from "@/lib/organization/billing-settings.logic";
import {
  countryFeatureOffered,
  DATA_BOX_COUNTRIES,
} from "@/lib/organization/country-feature.logic";
import { hasOrganizationManagementAccess } from "@/lib/organization/role-assignment.logic";
import {
  SETTINGS_ELSEWHERE,
  SETTINGS_MENU,
  settingsPlace,
  settingsPositionAt,
} from "@/routes/_protected.settings/-components/settings-shell/settings-map.logic";
import type {
  SettingsElsewhereLabelKey,
  SettingsElsewherePath,
  SettingsFind,
  SettingsGate,
  SettingsLabelKey,
  SettingsLineKey,
  SettingsMenuEntry,
  SettingsPagePath,
  SettingsPath,
  SettingsWordKey,
  SettingsWords,
} from "@/routes/_protected.settings/-components/settings-shell/settings-map.logic";

export type SettingsNavAccess = {
  role: Role | undefined;
  /** AI memory is on for the organization and the member may chat. */
  memory: boolean;
  /** Beta features may be switched on this host (dev, staging). */
  beta: boolean;
  previews: readonly SelfServeFeatureId[];
  /** Time and billing is on for the organization. */
  timeBilling: boolean;
  /** This deployment offers SharePoint, as far as that is known. */
  sharepoint: boolean;
  /** Plan and usage is available on this deployment. */
  usage: boolean;
  /** The member may delete the organization. */
  deleteOrganization: boolean;
  /** The provider settings show on the models page, as far as is known. */
  providerSettings: boolean;
  /** The local run ceiling shows on the models page, as far as is known. */
  localRuns: boolean;
  /** The released browser extension connects to this deployment. */
  browserExtension: boolean;
  /** The member may add a service by address in Library. */
  addService: boolean;
  /** The organization may check citations. */
  citationCheck: boolean;
  /** Chat's browser works on some websites, as far as is known. */
  browserSites: boolean;
  /** AI may do something without asking, as far as is known. */
  alwaysAllowed: boolean;
  /** A sign-in provider is connected, as far as is known. */
  ssoProvider: boolean;
  /** The members table has room for its further columns. */
  memberColumns: boolean;
  /** The organization's countries, once they are read. */
  practice: readonly PracticeJurisdiction[] | undefined;
};

type Gated = { gate?: SettingsGate };
type SettingsNavPage = SettingsWords & {
  to: SettingsPagePath;
  labelKey: SettingsLabelKey;
  finds: readonly SettingsFind[];
};

/** One row of the menu, with the pages a member may open behind it. */
export type SettingsNavEntry = {
  /** The entry's own address, which names it in the menu. */
  id: SettingsMenuEntry["to"];
  /** Where a press leads. */
  to: SettingsPath;
  labelKey: SettingsLabelKey;
  pages: readonly SettingsNavPage[];
};

type OpenGate = (item: Gated) => boolean;

const openGate = ({
  practice,
  role,
  timeBilling,
  previews,
  ...known
}: SettingsNavAccess): OpenGate => {
  const billing = isBillingSettingsAccessible({
    previewEnabled: timeBilling,
    role,
  });
  const chat =
    role !== undefined &&
    memberHasPermissions({
      role,
      billingAccess: false,
      permissions: { chat: ["create"] },
    });
  const open: Record<SettingsGate, boolean> = {
    ...known,
    alwaysAllowed: known.alwaysAllowed && chat,
    personalUsage: known.usage && chat,
    timeBillingPreview: known.beta && previews.includes("time-billing"),
    activityPreview: known.beta && previews.includes("activity-timeline"),
    agentsPreview: known.beta && previews.includes("local-agents"),
    billing,
    // Boxes saved outside these countries stay on the General page; only the
    // search does not name them, as reading them for it would cost a request.
    dataBoxes: countryFeatureOffered({
      countries: DATA_BOX_COUNTRIES,
      practice,
      records: "none",
    }),
    memberBillingAccess: billing && known.memberColumns,
    memoryExtraction: known.memory && known.providerSettings,
  };
  return ({ gate }) => gate === undefined || open[gate];
};

const entryPages = (
  entry: SettingsMenuEntry,
  isOpen: OpenGate,
): readonly SettingsNavPage[] => {
  const pages: readonly (SettingsNavPage & Gated)[] =
    entry.type === "group"
      ? entry.sections.flatMap(({ pages: rows }) => [...rows])
      : [entry, ...("detail" in entry ? [entry.detail] : [])];
  return pages.filter(isOpen).map(({ finds, labelKey, names, to, words }) => ({
    to,
    labelKey,
    names,
    words,
    finds: finds.filter(isOpen),
  }));
};

/**
 * The menu a member sees: their own settings, then, for organization
 * managers, the organization's. A grouped entry with one page behind it
 * leads straight to that page, and one with none is left out.
 */
export const settingsNavGroups = (access: SettingsNavAccess) => {
  const isOpen = openGate(access);
  const managed = hasOrganizationManagementAccess(access.role);
  return SETTINGS_MENU.filter(({ id }) => id === "you" || managed).map(
    ({ entries, id, labelKey }) => {
      const all: readonly SettingsMenuEntry[] = entries;
      return {
        id,
        labelKey,
        entries: all.flatMap((entry): SettingsNavEntry[] => {
          const pages = entryPages(entry, isOpen);
          const [only] = pages;
          if (only === undefined) {
            return [];
          }
          return [
            {
              id: entry.to,
              to: pages.length === 1 ? only.to : entry.to,
              labelKey: entry.labelKey,
              pages,
            },
          ];
        }),
      };
    },
  );
};

export type SettingsNavGroup = ReturnType<typeof settingsNavGroups>[number];

type ActiveSettingsEntry = {
  /** The menu entry the page stands under, where the member has it. */
  entry: SettingsNavEntry | undefined;
  /** The open page's own name: a row's page is named itself, not its group. */
  pageLabelKey: SettingsLabelKey;
};

/** The page an address opens and its menu entry. The page keeps its name
 *  also where no gate offers it: whoever opened its address is still there. */
export const activeSettingsEntry = (
  groups: readonly SettingsNavGroup[],
  pathname: string,
): ActiveSettingsEntry | undefined => {
  const position = settingsPositionAt(pathname);
  if (position === undefined) {
    return undefined;
  }
  const { page, parent = page } = position;
  return {
    entry: groups
      .flatMap(({ entries }) => entries)
      .find(({ id }) => id === parent.to),
    pageLabelKey: page.labelKey,
  };
};

/** The keyboard shortcuts have no page here: Help and feedback opens them. */
type ShortcutsLabelKey =
  "navigation.shortcutsDialog.title" | "guides.help.title";

type FindableLabelKey =
  SettingsLabelKey | SettingsElsewhereLabelKey | ShortcutsLabelKey;

export type SettingsAnswer = {
  id: string;
  label: string;
  opens:
    | { type: "page"; to: SettingsPath | SettingsElsewherePath }
    | { type: "setting"; to: SettingsPath; setting: SettingsLabelKey }
    | { type: "shortcuts" }
    /** Nothing to open from here: `where` says where it is. */
    | { type: "nothing" };
  /** Where it is: the names on the way to its page, or one plain line. */
  where:
    | {
        type: "place";
        names: readonly (SettingsLabelKey | ShortcutsLabelKey)[];
      }
    | { type: "line"; line: SettingsLineKey };
};

type Findable = SettingsWords & {
  labelKey: FindableLabelKey;
  answer: Omit<SettingsAnswer, "label">;
};

const settingsElsewhere = (): Findable[] =>
  SETTINGS_ELSEWHERE.map(({ labelKey, line, opens, words }) => ({
    labelKey,
    words,
    answer: {
      id: labelKey,
      opens,
      where: { type: "line", line },
    },
  }));

const settingsFindable = (groups: readonly SettingsNavGroup[]): Findable[] => {
  const entries = groups.flatMap((group) => group.entries);
  const pages = entries.flatMap((entry) => entry.pages);
  // A group's own page is found by its name, before the pages behind it.
  const places = entries.flatMap(
    (entry): (SettingsWords & Pick<SettingsNavEntry, "labelKey" | "to">)[] =>
      entry.pages.some((page) => page.to === entry.to)
        ? [...entry.pages]
        : [entry, ...entry.pages],
  );
  return [
    ...places.map(({ labelKey, names, to, words }): Findable => ({
      labelKey,
      names,
      words,
      answer: {
        id: to,
        opens: { type: "page", to },
        where: { type: "place", names: settingsPlace(to).slice(0, -1) },
      },
    })),
    ...pages.flatMap(({ finds, to }) =>
      finds.map(({ labelKey, names, shownAs, words = [] }): Findable => ({
        labelKey,
        names,
        words: shownAs === undefined ? words : [shownAs, ...words],
        answer: {
          id: `${to} ${labelKey}`,
          opens: { type: "setting", to, setting: labelKey },
          where: { type: "place", names: settingsPlace(to) },
        },
      })),
    ),
  ];
};

const SHORTCUTS: Findable = {
  labelKey: "navigation.shortcutsDialog.title",
  answer: {
    id: "keyboard-shortcuts",
    opens: { type: "shortcuts" },
    where: { type: "place", names: ["guides.help.title"] },
  },
};

type FindSettingsOptions = {
  groups: readonly SettingsNavGroup[];
  query: string;
  translate: (key: FindableLabelKey | SettingsWordKey) => string;
};

export const MOST_ANSWERS_TO_A_WORD = 5;

const WORD_BREAK = /[^\p{L}\p{N}]+/u;

/** Arabic joins conjunctions, prepositions and the article to the noun.
 * With ل + ال, the written prefix is لل. */
const matchesWord = (word: string, term: string): boolean => {
  if (word === term) {
    return true;
  }
  if (!/^\p{Script=Arabic}{2,}$/u.test(term)) {
    return false;
  }
  if (word.endsWith(term)) {
    return /^[وف]?(?:[بكل]?(?:ال)?|لل)$/u.test(word.slice(0, -term.length));
  }
  return term.startsWith("ال") && word.replace(/^[وف]?لل/u, "ال") === term;
};

const singleWord = (query: string) => {
  const [first, second] = foldSearchMatchText(query.toWellFormed())
    .split(WORD_BREAK)
    .filter(Boolean);
  return second === undefined ? first : undefined;
};

/** Every page and setting the member can open that is called or looked for by
 *  what was typed, the best match first; a page comes before a setting that
 *  matches as well. What the menu has no row for (the keyboard shortcuts, and
 *  what lives elsewhere) is found too. */
export const findSettings = ({
  groups,
  query,
  translate,
}: FindSettingsOptions): SettingsAnswer[] => {
  const term = singleWord(query);
  const items = [...settingsFindable(groups), SHORTCUTS, ...settingsElsewhere()]
    .map(({ answer, labelKey, names = [], words = [] }) => {
      const title = translate(labelKey);
      const name = foldSearchMatchText(title);
      const parts = name.split(WORD_BREAK);
      const literal = term !== undefined && parts.includes(term);
      const whole =
        literal ||
        (term !== undefined && parts.some((word) => matchesWord(word, term)));
      const aliases = [...words.map((word) => translate(word)), ...names];
      // Include a detached spelling too, e.g. الذكاء in للذكاء.
      const titles = whole && !literal ? [title, term] : [title];
      return {
        answer,
        title,
        aliases,
        titles,
        whole,
        literal,
        // Keep “faktura” (invoice) out of “Čas a fakturace”.
        excluded:
          labelKey === "common.timeBilling" &&
          term !== undefined &&
          !name.startsWith(term) &&
          !whole,
      };
    })
    .filter(({ excluded }) => !excluded);
  const ranked = rankBySearchQuery({
    items,
    query,
    matching: "word-forms",
    fields: ({ titles, aliases }) => [...titles, ...aliases],
  });
  const result = ({ answer, title }: (typeof items)[number]) => ({
    ...answer,
    label: title,
  });
  if (term === undefined || !ranked.some(({ whole }) => whole)) {
    return ranked.map(result);
  }

  // Keep every matching title. Use the remaining places for aliases, so
  // “VAT number” still finds Seller profiles before more distant matches.
  const byTitle = rankBySearchQuery({
    items,
    query,
    matching: "word-forms",
    fields: ({ titles }) => titles,
  });
  const titleHits = new Set(byTitle);
  const aliasHits = ranked.filter((item) => !titleHits.has(item));
  const priority = (item: (typeof items)[number]) => {
    if (item.literal) {
      return 0;
    }
    if (item.whole) {
      return 1;
    }
    if (titleHits.has(item)) {
      return 2;
    }
    const names = item.aliases.map((alias) => foldSearchMatchText(alias));
    if (names.some((name) => matchesWord(name, term))) {
      return 3;
    }
    if (
      names.some((name) =>
        name.split(WORD_BREAK).some((word) => matchesWord(word, term)),
      )
    ) {
      return 4;
    }
    return 5;
  };
  return [...byTitle, ...aliasHits]
    .map((item) => ({ item, rank: priority(item) }))
    .toSorted((a, b) => a.rank - b.rank)
    .filter(
      ({ item }, index) =>
        index < MOST_ANSWERS_TO_A_WORD || titleHits.has(item),
    )
    .map(({ item }) => result(item));
};
