import { describe, expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import path from "node:path";

import { ORGANIZATION_ROLE_NAMES } from "@stll/auth-model";
import { stripDiacritics } from "@stll/text-normalize";

import cs from "@/i18n/langs/cs.json";
import en from "@/i18n/langs/en.json";
import { MOVED_SETTINGS, movedSettings } from "@/routes/-moved-settings.logic";
import { MEMORY_TABS } from "@/routes/_protected.settings/-components/account/memory/memory-tabs.logic";
import {
  settingAt,
  SETTINGS_ELSEWHERE,
  SETTINGS_MENU,
  settingsPlace,
  settingTitles,
} from "@/routes/_protected.settings/-components/settings-shell/settings-map.logic";
import type {
  SettingsFind,
  SettingsGate,
  SettingsWords,
} from "@/routes/_protected.settings/-components/settings-shell/settings-map.logic";
import {
  activeSettingsEntry,
  findSettings,
  MOST_ANSWERS_TO_A_WORD,
  settingsNavGroups,
} from "@/routes/_protected.settings/-components/settings-shell/settings-nav";
import type { SettingsNavAccess } from "@/routes/_protected.settings/-components/settings-shell/settings-nav";
import { ALL_OPEN } from "@/routes/_protected.settings/-components/settings-shell/settings-nav.test-fixtures";

const ALL_CLOSED = {
  role: "owner",
  memory: false,
  beta: false,
  previews: [],
  citationCheck: false,
  timeBilling: false,
  usage: false,
  sharepoint: false,
  addService: false,
  browserExtension: false,
  browserSites: false,
  alwaysAllowed: false,
  deleteOrganization: false,
  localRuns: false,
  memberColumns: false,
  providerSettings: false,
  ssoProvider: false,
  practice: undefined,
} satisfies SettingsNavAccess;

/** What closes each gate and leaves the rest as they are. */
const CLOSES = {
  beta: { beta: false },
  agentsPreview: { previews: [] },
  timeBillingPreview: { previews: [] },
  activityPreview: { previews: [] },
  billing: { timeBilling: false },
  addService: { addService: false },
  browserExtension: { browserExtension: false },
  browserSites: { browserSites: false },
  alwaysAllowed: { alwaysAllowed: false },
  citationCheck: { citationCheck: false },
  dataBoxes: { practice: [] },
  deleteOrganization: { deleteOrganization: false },
  localRuns: { localRuns: false },
  memberBillingAccess: { memberColumns: false },
  memory: { memory: false },
  memoryExtraction: { memory: false },
  providerSettings: { providerSettings: false },
  sharepoint: { sharepoint: false },
  ssoProvider: { ssoProvider: false },
  usage: { usage: false },
  personalUsage: { usage: false },
} satisfies Record<SettingsGate, Partial<SettingsNavAccess>>;

const MENU_PAGES = SETTINGS_MENU.flatMap(({ entries }) => [...entries]).flatMap(
  (
    entry,
  ): (SettingsWords & { finds: readonly SettingsFind[]; to: string })[] =>
    entry.type === "group"
      ? entry.sections.flatMap(({ pages }) => [...pages])
      : [entry, ...("detail" in entry ? [entry.detail] : [])],
);

const paths = (access: SettingsNavAccess) =>
  settingsNavGroups(access).map(({ entries, id }) => [
    id,
    entries.map(({ to }) => to),
  ]);

const openPages = (access: SettingsNavAccess) =>
  settingsNavGroups(access).flatMap(({ entries }) =>
    entries.flatMap(({ pages }) => pages.map(({ to }) => to)),
  );

type Translate = Parameters<typeof findSettings>[0]["translate"];

const translator =
  (messages: unknown) =>
  (key: Parameters<Translate>[0]): string => {
    let node = messages;
    for (const part of key.split(".")) {
      node =
        typeof node === "object" && node !== null
          ? Object.getOwnPropertyDescriptor(node, part)?.value
          : undefined;
    }
    if (typeof node !== "string") {
      throw new TypeError(`No message at ${key}`);
    }
    return node;
  };

type SearchOptions = { access?: SettingsNavAccess; messages?: unknown };

const search = (
  query: string,
  { access = ALL_OPEN, messages = en }: SearchOptions = {},
) =>
  findSettings({
    groups: settingsNavGroups(access),
    query,
    translate: translator(messages),
  });

const LANGS = path.resolve(import.meta.dir, "../../../../i18n/langs");

const LOCALES = (await readdir(LANGS))
  .filter((name) => name.endsWith(".json"))
  .map((name) => name.replace(/\.json$/u, ""));

const messagesOf = async (locale: string): Promise<unknown> =>
  await Bun.file(path.join(LANGS, `${locale}.json`)).json();

/** Everything found by other words, by the id of its answer. */
const FOUND_BY_WORDS: readonly {
  id: string;
  names?: readonly string[] | undefined;
  words?: readonly Parameters<Translate>[0][] | undefined;
}[] = [
  ...MENU_PAGES.flatMap(({ finds, names, to, words }) => [
    { id: to, names, words },
    ...finds.map((find) => ({
      id: `${to} ${find.labelKey}`,
      names: find.names,
      words: find.words,
    })),
  ]),
  ...SETTINGS_ELSEWHERE.map(({ labelKey, words }) => ({
    id: labelKey,
    words: [labelKey, ...words],
  })),
];

describe("the settings menu", () => {
  test("managers see their own settings, then the organization's", () => {
    expect(paths(ALL_OPEN)).toEqual([
      [
        "you",
        [
          "/settings/account/profile",
          "/settings/account/notifications",
          "/settings/account/security",
          "/settings/account/connections",
          "/settings/account/memory",
        ],
      ],
      [
        "organization",
        [
          "/settings/organization/general",
          "/settings/organization/members",
          "/settings/organization/security",
          "/settings/organization/ai",
          "/settings/organization/matters",
          "/settings/organization/billing",
          "/settings/organization/usage",
        ],
      ],
    ]);
  });

  test.each(ORGANIZATION_ROLE_NAMES)(
    "the organization's settings follow management access: %s",
    (role) => {
      const ids = settingsNavGroups({ ...ALL_OPEN, role }).map(({ id }) => id);
      expect(ids.includes("organization")).toBe(
        role === "owner" || role === "admin",
      );
      expect(ids).toContain("you");
    },
  );

  test("AI use opens the personal report once, only for members who may open it", () => {
    const personal = (access: SettingsNavAccess) =>
      search("AI use", { access }).filter(
        ({ id }) => id === "/settings/account/activity",
      );
    expect(personal({ ...ALL_OPEN, role: "member" })).toMatchObject([
      { opens: { type: "page", to: "/settings/account/activity" } },
    ]);
    expect(personal({ ...ALL_OPEN, usage: false })).toEqual([]);
    expect(personal({ ...ALL_OPEN, role: "external" })).toEqual([]);
  });

  test("an unknown role shows and finds only the account", () => {
    const access = { ...ALL_OPEN, role: undefined };
    expect(openPages({ ...ALL_OPEN, role: "external" })).not.toContain(
      "/settings/account/activity",
    );
    expect(settingsNavGroups(access).map(({ id }) => id)).toEqual(["you"]);
    // Their own second step, never the organization's rule about it.
    expect(search("two-factor", { access }).map(({ id }) => id)).toEqual([
      "/settings/account/security settings.account.twoFactor.authenticatorApp",
    ]);
    expect(search("VAT", { access })).toEqual([]);
  });

  test("closed gates hide only their own pages", () => {
    const shown = openPages(ALL_CLOSED);
    expect(shown).not.toContain("/settings/account/memory");
    expect(shown).not.toContain("/settings/account/activity");
    expect(shown).not.toContain("/settings/organization/billing");
    expect(shown).not.toContain("/settings/organization/usage");
    expect(shown).not.toContain("/settings/organization/activity");
    expect(shown).not.toContain("/settings/organization/sharepoint");
    expect(shown).toContain("/settings/organization/matter-numbering");
    expect(shown).toContain("/settings/account/profile");
    expect(shown).toContain("/settings/account/security");
  });

  test("a page behind a group marks the group's entry and keeps its own name", () => {
    const groups = settingsNavGroups(ALL_OPEN);
    const at = (pathname: string) => {
      const active = activeSettingsEntry(groups, pathname);
      return active && [active.entry?.id, active.pageLabelKey];
    };
    expect(at("/settings/organization/sso")).toEqual([
      "/settings/organization/security",
      "settings.organization.sso.title",
    ]);
    expect(at("/settings/organization/security")).toEqual([
      "/settings/organization/security",
      "settings.account.security.title",
    ]);
    expect(at("/settings/account/profile")).toEqual([
      "/settings/account/profile",
      "common.profile",
    ]);
    expect(at("/settings/account/activity")).toEqual([
      "/settings/account/profile",
      "settings.organization.activity.own",
    ]);
    expect(at("/settings/organization/activity")).toEqual([
      "/settings/organization/usage",
      "settings.organization.activity.firm",
    ]);
    expect(at("/settings/elsewhere")).toBeUndefined();
  });
});

test("a page no gate offers still has its name for whoever is on it", () => {
  const active = activeSettingsEntry(
    settingsNavGroups(ALL_CLOSED),
    "/settings/organization/sharepoint",
  );
  expect(active?.pageLabelKey).toBe("sharepoint.title");
  expect(active?.entry?.id).toBe("/settings/organization/matters");
});

describe("the settings search", () => {
  test("a page with an AI use link appears once in search", () => {
    for (const [query, address] of [
      ["Profile", "/settings/account/profile"],
      ["Plan and usage", "/settings/organization/usage"],
    ] as const) {
      expect(search(query).filter(({ id }) => id === address)).toHaveLength(1);
    }
  });

  test("whole title words lead and useful aliases fill the remaining places", () => {
    const labels = (query: string) => search(query).map(({ label }) => label);
    const providers = en.organization.aiConfig.providersPanel;
    expect(labels("Chat").at(0)).toBe(en.settings.account.chatNotifications);
    expect(labels("Chat")).toContain(en.settings.account.documentsAndChat);
    expect(labels("Chat").length).toBeLessThanOrEqual(MOST_ANSWERS_TO_A_WORD);
    expect(labels("vat")).toEqual([
      en.billing.vatRates.title,
      en.billing.sellerProfiles.title,
    ]);
    expect(labels("ChatGPT")).toContain(providers);
    expect(labels("ChatG")).toContain(providers);

    const services = en.settings.organization.aiPage.services;
    const translate = translator(en);
    const serviceLabels = (query: string) =>
      findSettings({
        groups: settingsNavGroups(ALL_OPEN),
        query,
        translate: (key) =>
          key === "workspaces.overview.activity.targets.translation"
            ? "Translate documents"
            : translate(key),
      }).map(({ label }) => label);
    const documents = serviceLabels("Documents");
    expect(documents).toHaveLength(MOST_ANSWERS_TO_A_WORD);
    expect(documents).toContain(services);
    expect(documents).not.toContain(en.common.letterhead.name);
    expect(
      documents.indexOf(en.settings.account.documentsAndChat),
    ).toBeLessThan(documents.indexOf(services));
    expect(serviceLabels("Translate documents")).toContain(services);
    expect(serviceLabels("Translate")).toContain(services);
  });

  test("finds a setting by a word of it, inside its page", () => {
    expect(search("VAT").at(0)).toMatchObject({
      label: en.billing.vatRates.title,
      where: { type: "place", names: ["settings.menu.billing"] },
      opens: {
        type: "setting",
        to: "/settings/organization/billing",
        setting: "billing.vatRates.title",
      },
    });
    expect(search("two-factor").map(({ opens }) => opens)).toContainEqual({
      type: "page",
      to: "/settings/organization/two-factor",
    });
  });

  test("finds the keyboard shortcuts for everyone, with no row in the menu", () => {
    for (const access of [ALL_OPEN, { ...ALL_CLOSED, role: undefined }]) {
      expect(search("shortcuts", { access })).toEqual([
        {
          id: "keyboard-shortcuts",
          label: en.navigation.shortcutsDialog.title,
          opens: { type: "shortcuts" },
          where: { type: "place", names: ["guides.help.title"] },
        },
      ]);
    }
  });

  test.each(LOCALES)(
    "every word in %s finds its setting, among few others",
    async (locale) => {
      const messages = await messagesOf(locale);
      const translate = translator(messages);
      const missed: string[] = [];
      for (const { id, names = [], words = [] } of FOUND_BY_WORDS) {
        for (const word of [...words.map(translate), ...names]) {
          const found = search(word, { messages });
          if (
            found.length > MOST_ANSWERS_TO_A_WORD ||
            found.every((answer) => answer.id !== id)
          ) {
            missed.push(
              `${word} -> ${id}: ${found.map(({ label }) => label).join(", ")}`,
            );
          }
        }
      }
      expect(missed).toEqual([]);
    },
  );

  test.each([
    ["sazba", "billing.rates.rates"],
    ["faktury", "billing.sellerProfiles.title"],
    ["faktura", "billing.sellerProfiles.title"],
    ["faktura.", "billing.sellerProfiles.title"],
    ["doména", "settings.organization.sso.domains.title"],
    ["datová schránka", "settings.organization.dataBoxes.title"],
    ["uživatel", "/settings/organization/members"],
    ["pozvánky", "/settings/organization/members"],
    ["hodinové sazby", "billing.rates.rates"],
    ["bankovního účtu", undefined],
    ["email", "settings.account.security.emails.title"],
  ])("the Czech %s finds %s by another form of its word", (query, target) => {
    const ids = search(query, { messages: cs }).map(({ id }) => id);
    expect(ids.length).toBeLessThanOrEqual(MOST_ANSWERS_TO_A_WORD);
    if (target === undefined) {
      expect(ids).toEqual([]);
    } else {
      expect(ids.some((id) => id.endsWith(target))).toBe(true);
    }
  });

  test("what is no setting here says where it is", () => {
    expect(search("password").at(0)).toMatchObject({
      opens: { setting: "settings.account.signInMethods.title" },
      where: { type: "line", line: "settings.words.noPassword" },
    });
    for (const word of ["dark mode", "theme", "sign out"]) {
      expect(search(word).at(0)).toMatchObject({
        opens: { type: "nothing" },
        where: { type: "line", line: "settings.words.inUserMenu" },
      });
    }
    for (const [word, to] of [
      ["letterhead", "/knowledge/styles"],
      ["templates", "/knowledge/templates"],
      ["template", "/knowledge/templates"],
    ] as const) {
      expect(search(word).at(0)).toMatchObject({
        opens: { type: "page", to },
        where: { type: "line", line: "settings.words.inLibrary" },
      });
    }
  });

  test.each([
    ["hu", "árak"],
    ["et", "hinnad"],
    ["ar", "أسعار"],
  ])("the %s plural %s finds the plan", async (locale, query) => {
    const messages = await messagesOf(locale);
    expect(search(query, { messages }).map(({ id }) => id)).toContain(
      "/settings/organization/usage",
    );
  });

  test.each([
    ["Protect individuals", "settings.organization.activity.protect"],
    ["web search", "settings.connections.browserSiteAllowed"],
    ["always allow", "settings.connections.browserSiteAllowed"],
    ["CLI", "settings.connections.cliTitle"],
    ["check citations", "settings.account.checkCitationsWhileWriting"],
    ...MEMORY_TABS.map(
      ({ labelKey }) => [translator(en)(labelKey), labelKey] as const,
    ),
  ])("%s finds %s", (query, setting) => {
    expect(search(query).map(({ opens }) => opens)).toContainEqual(
      expect.objectContaining({ setting }),
    );
  });

  test("the domains are found before a provider is connected", () => {
    const access = { ...ALL_OPEN, ssoProvider: false };
    const setting = "settings.organization.sso.domains.title";
    for (const query of ["domains", "verify domain"]) {
      expect(
        search(query, { access }).map(({ opens }) => opens),
      ).toContainEqual({
        type: "setting",
        to: "/settings/organization/sso",
        setting,
      });
    }
    expect(
      settingTitles({ pathname: "/settings/organization/sso", setting }),
    ).toEqual([setting, "settings.organization.sso.overview.domainTitle"]);
  });

  test("the leave bookmark targets the access row inside the fold even when the fold shares the action name", () => {
    expect(
      settingTitles({
        pathname: "/settings/organization/general",
        setting: "admin.leaveOrganization",
      }),
    ).toEqual(["settings.organization.accessSummary"]);
  });

  test("existing connection links land on the grouped headings", () => {
    const pathname = "/settings/account/connections";
    expect(settingTitles({ pathname, setting: "agentSetup.title" })).toContain(
      "settings.connections.connectedAppsTitle",
    );
    expect(settingTitles({ pathname, setting: "sharepoint.title" })).toContain(
      "settings.connections.filesElsewhere",
    );
  });

  test("ignores case and accents", () => {
    const messages = cs;
    const title = cs.settings.organization.twoFactor.title;
    const plain = stripDiacritics(title);
    expect(plain).not.toBe(title);
    for (const typed of [title, plain, plain.toUpperCase()]) {
      expect(search(typed, { messages }).at(0)?.label).toBe(title);
    }
  });

  test("finds nothing a member cannot open", () => {
    const access = ALL_CLOSED;
    for (const query of [
      en.billing.vatRates.title,
      en.billing.numberSeries.title,
      en.memory.pageTitle,
      en.settings.account.beta,
      en.settings.organization.dataBoxes.title,
      en.organization.members.billingAccess,
      en.admin.planAndUsage,
      en.sharepoint.title,
    ]) {
      expect(search(query).length).toBeGreaterThan(0);
      expect(search(query, { access })).toEqual([]);
    }
  });

  test("a setting its page does not show this member is not found", () => {
    const translate = translator(en);
    for (const { finds, to } of MENU_PAGES) {
      for (const { gate, labelKey } of finds) {
        if (gate === undefined) {
          continue;
        }
        const found = (access: SettingsNavAccess) =>
          search(translate(labelKey), { access }).some(
            ({ opens }) =>
              opens.type === "setting" &&
              opens.to === to &&
              opens.setting === labelKey,
          );
        expect(found(ALL_OPEN)).toBe(true);
        expect([labelKey, found({ ...ALL_OPEN, ...CLOSES[gate] })]).toEqual([
          labelKey,
          false,
        ]);
      }
    }
  });

  test("old names and bookmarks still reach General in every language", async () => {
    const pathname = "/settings/organization/general";
    for (const locale of LOCALES) {
      const messages = await messagesOf(locale);
      const translate = translator(messages);
      for (const [hash, setting, alias] of [
        [
          "settings.organization.practiceJurisdictions",
          "settings.organization.practiceCountries",
          "Jurisdiction",
        ],
        [
          "settings.organization.slug.title",
          "settings.organization.supportId",
          "Handle",
        ],
        ["admin.organizationId", "settings.organization.supportId", "ID"],
      ] as const) {
        expect(settingAt({ hash, pathname })).toBe(setting);
        for (const term of [translate(hash), alias]) {
          expect(search(term, { messages }).map(({ id }) => id)).toContain(
            `${pathname} ${setting}`,
          );
        }
      }
    }
  });

  test("the old and new Profile names lead to the same settings in every language", async () => {
    for (const locale of LOCALES) {
      const messages = await messagesOf(locale);
      const translate = translator(messages);
      for (const [oldKey, newKey] of [
        ["settings.account.preferredName", "settings.account.nameInWord"],
        [
          "settings.account.wordEditShortcut",
          "settings.account.initialsInWord",
        ],
        [
          "settings.account.localePreferences",
          "settings.account.datesAndNumbers",
        ],
      ] as const) {
        expect(
          settingAt({ hash: oldKey, pathname: "/settings/account/profile" }),
        ).toBe(newKey);
        for (const key of [oldKey, newKey]) {
          expect(
            search(translate(key), { messages }).map((result) => result.id),
          ).toContain(`/settings/account/profile ${newKey}`);
        }
      }
    }
  });
  test.each([
    ["الذكاء", "الذكاء الاصطناعي"],
    ["قانوني", "ملف قانوني"],
  ])(
    "literal Arabic title words come before attached forms of %s",
    async (query, title) => {
      const messages = await messagesOf("ar");
      expect(search(query, { messages }).at(0)?.label).toBe(title);
    },
  );

  test("Arabic settings words remain searchable without attached particles", async () => {
    const messages = await messagesOf("ar");
    const missed: string[] = [];
    for (const { id, label } of search("", { messages })) {
      for (const word of label.match(/\p{Script=Arabic}+/gu) ?? []) {
        const noun = /^[وف]?(?:[بك]?ال|لل)(.{2,})$/u.exec(word)?.[1];
        if (noun === undefined) {
          continue;
        }
        for (const term of [noun, `ال${noun}`]) {
          if (!search(term, { messages }).some((answer) => answer.id === id)) {
            missed.push(`${term} -> ${label}`);
          }
        }
      }
    }
    expect(missed).toEqual([]);
  });

  test("the billing preview accepts a whole Arabic word after a particle", async () => {
    const messages = await messagesOf("ar");
    const translate = translator(messages);
    const id = "/settings/account/profile common.timeBilling";
    const billing = "الفوترة";
    expect(search(billing, { messages }).map((answer) => answer.id)).toContain(
      id,
    );
    for (const prefix of ["و", "ف", "ب", "ل", "ك", "ال", "وبال", "فلل"]) {
      const answers = findSettings({
        groups: settingsNavGroups(ALL_OPEN),
        query: "فوترة",
        translate: (key) =>
          key === "common.timeBilling"
            ? `الوقت ${prefix}فوترة`
            : translate(key),
      });
      expect(answers.map((answer) => answer.id)).toContain(id);
    }
    for (const [query, catalog] of [
      ["فوتر", messages],
      ["faktura", cs],
    ] as const) {
      expect(
        search(query, { messages: catalog }).map((answer) => answer.id),
      ).not.toContain(id);
    }
  });

  test("only offered previews appear in Profile search, including compound names", () => {
    const id = "/settings/account/profile common.timeBilling";
    for (const query of ["time billing", "time-billing", "time&billing"]) {
      expect(search(query).map((answer) => answer.id)).toContain(id);
    }
    for (const access of [
      { ...ALL_OPEN, beta: false },
      { ...ALL_OPEN, previews: ["local-agents"] as const },
    ]) {
      expect(
        search(en.common.timeBilling, { access }).map((answer) => answer.id),
      ).not.toContain(id);
    }
  });
  test("an address points only at a setting its own page has", () => {
    const pathname = "/settings/account/profile";
    expect(settingAt({ hash: "settings.account.beta", pathname })).toBe(
      "settings.account.beta",
    );
    expect(
      settingAt({ hash: "billing.vatRates.title", pathname }),
    ).toBeUndefined();
    expect(settingAt({ hash: "", pathname })).toBeUndefined();
  });

  test("every name in the list finds its own page", () => {
    const translate = translator(en);
    for (const { entries } of settingsNavGroups(ALL_OPEN)) {
      for (const { pages } of entries) {
        for (const { finds, labelKey, to } of pages) {
          expect(
            search(translate(labelKey)).map(({ opens }) => opens),
          ).toContainEqual({ type: "page", to });
          for (const { labelKey: setting } of finds) {
            expect(
              search(translate(setting)).map(({ opens }) => opens),
            ).toContainEqual({ type: "setting", to, setting });
            expect(settingAt({ hash: setting, pathname: to })).toBe(setting);
          }
        }
      }
    }
  });
});

/** Addresses with no page of their own. */
const REDIRECTS: ReadonlySet<string> = new Set([
  ...Object.keys(MOVED_SETTINGS),
  "/settings/organization/index",
]);

/**
 * Every row of the settings menu before its pages were grouped, as
 * `settings-shell.pending.tsx` listed them: its address and its name.
 */
const EARLIER_MENU = [
  ["/settings/account/profile", "common.profile"],
  ["/settings/account/security", "settings.account.security.title"],
  ["/settings/account/notifications", "notifications.title"],
  ["/settings/account/connections", "settings.connections.title"],
  ["/settings/account/memory", "memory.pageTitle"],
  ["/settings/account/beta", "settings.account.beta"],
  ["/settings/organization/general", "admin.general"],
  ["/settings/organization/members", "common.members"],
  ["/settings/organization/sso", "settings.organization.sso.title"],
  [
    "/settings/organization/two-factor",
    "settings.organization.twoFactor.title",
  ],
  ["/settings/organization/connections", "settings.connections.title"],
  ["/settings/organization/usage", "admin.planAndUsage"],
  ["/settings/organization/audit-logs", "settings.organization.auditLogs"],
  ["/settings/organization/ai", "admin.modelsAndProviders"],
  [
    "/settings/organization/anonymization",
    "settings.organization.anonymization.title",
  ],
  ["/settings/organization/dictation", "settings.organization.dictation.title"],
  ["/settings/organization/tools", "knowledge.sections.tools.title"],
  [
    "/settings/organization/matter-numbering",
    "settings.organization.matterNumbering",
  ],
  [
    "/settings/organization/document-types",
    "settings.organization.documentTypes.title",
  ],
  ["/settings/organization/number-series", "billing.numberSeries.title"],
  ["/settings/organization/billing", "admin.timeAndBilling"],
] as const;

/** Pages the menu names in other words than it did. */
const RENAMED: Partial<Record<(typeof EARLIER_MENU)[number][0], string>> = {
  "/settings/account/security": "settings.menu.signIn",
  "/settings/organization/connections": "sharepoint.title",
  "/settings/organization/billing": "settings.menu.billing",
};

test.each(EARLIER_MENU)(
  "%s, which the menu had before, still opens %s",
  (address, name) => {
    const { setting, to } =
      address in MOVED_SETTINGS
        ? movedSettings(address)
        : { setting: undefined, to: address };
    const entry = SETTINGS_MENU.flatMap(({ entries }) => [...entries])
      .flatMap((item): { to: string; names: string[]; finds: string[] }[] =>
        item.type === "page"
          ? [
              {
                to: item.to,
                names: [item.labelKey],
                finds: item.finds.map((find) => find.labelKey),
              },
            ]
          : [
              {
                to: item.to,
                // The group's page lists the pages behind it by name.
                names: item.sections.flatMap(({ pages }) =>
                  pages.map((page) => page.labelKey),
                ),
                finds: [],
              },
              ...item.sections.flatMap(({ pages }) =>
                pages.map((page) => ({
                  to: page.to,
                  names: [page.labelKey],
                  finds: page.finds.map((find) => find.labelKey),
                })),
              ),
            ],
      )
      .find((item) => item.to === to);
    const expected = RENAMED[address] ?? name;
    expect(setting === undefined ? entry?.names : entry?.finds).toContain(
      expected,
    );
    if (setting !== undefined) {
      expect<string>(setting).toBe(expected);
    }
  },
);

test("every settings route is in the list, and every place in it has a route", async () => {
  const directory = path.resolve(import.meta.dir, "../..");
  const routes = (await readdir(directory))
    .filter((name) => /^(?:account|organization)\.[\w-]+\.tsx$/u.test(name))
    .map((name) => `/settings/${name.replace(/\.tsx$/u, "").replace(".", "/")}`)
    .filter((route) => !REDIRECTS.has(route));
  const listed = SETTINGS_MENU.flatMap(({ entries }) => [...entries]).flatMap(
    (entry): string[] =>
      entry.type === "group"
        ? [
            entry.to,
            ...entry.sections.flatMap(({ pages }) => pages.map(({ to }) => to)),
          ]
        : [entry.to, ...("detail" in entry ? [entry.detail.to] : [])],
  );
  expect(listed.toSorted()).toEqual(routes.toSorted());
  expect(new Set(listed).size).toBe(listed.length);
});

test("a place names the group before the page behind it", () => {
  expect(settingsPlace("/settings/organization/sso")).toEqual([
    "settings.account.security.title",
    "settings.organization.sso.title",
  ]);
  expect(settingsPlace("/settings/organization/billing")).toEqual([
    "settings.menu.billing",
  ]);
});
