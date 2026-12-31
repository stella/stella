import { panic } from "better-result";

import { MEMORY_TABS } from "@/routes/_protected.settings/-components/account/memory/memory-tabs.logic";

/*
 * The one list of what the settings area holds. The menu, its search, the
 * breadcrumbs, the page titles and the grouped pages all read it, so a page
 * is named and placed once. A page is either an entry of the menu or a row of
 * a grouped entry (Security, AI, Matters and documents); `finds` names the
 * settings on it, by the words the page itself shows, for the search.
 *
 * People also look for a setting by other words than the page's: `words` are
 * texts of their own, so each stands in every language, and `names` read the
 * same in all of them. A word may stand at more than one setting.
 *
 * A `gate` closes what a member cannot open or would not see: a closed page
 * is in no menu, no grouped page and no search answer.
 */

/** What a member may see beyond the role that opens the organization. */
export type SettingsGate =
  | "beta"
  | "agentsPreview"
  | "activityPreview"
  | "timeBillingPreview"
  | "billing"
  | "browserExtension"
  | "browserSites"
  | "alwaysAllowed"
  | "addService"
  | "citationCheck"
  | "dataBoxes"
  | "deleteOrganization"
  | "localRuns"
  | "memberBillingAccess"
  | "memory"
  | "memoryExtraction"
  | "providerSettings"
  | "sharepoint"
  | "ssoProvider"
  | "personalUsage"
  | "usage";

export const SETTINGS_MENU = [
  {
    id: "you",
    labelKey: "common.you",
    entries: [
      {
        type: "page",
        to: "/settings/account/profile",
        detail: {
          to: "/settings/account/activity",
          labelKey: "settings.organization.activity.own",
          gate: "personalUsage",
          finds: [],
        },
        labelKey: "common.profile",
        finds: [
          { labelKey: "common.displayName" },
          { labelKey: "settings.organization.timeZone.title" },
          {
            labelKey: "settings.account.documentsAndChat",
            words: ["common.documents", "navigation.chat"],
          },
          {
            labelKey: "settings.account.nameInWord",
            words: ["settings.account.preferredName"],
          },
          {
            labelKey: "settings.account.initialsInWord",
            words: ["settings.account.wordEditShortcut"],
          },
          {
            labelKey: "settings.account.checkCitationsWhileWriting",
            gate: "citationCheck",
          },
          {
            labelKey: "settings.account.datesAndNumbers",
            words: ["settings.account.localePreferences"],
          },
          { labelKey: "common.language" },
          {
            labelKey: "appearance.regionalFormat",
            words: ["templates.dateFormatStyle"],
          },
          { labelKey: "appearance.calendar" },
          { labelKey: "appearance.weekStart" },
          { labelKey: "appearance.numbers" },
          { labelKey: "settings.account.chatTechnicalDetails" },
          {
            labelKey: "settings.account.deleteAccount",
            words: ["settings.words.closeAccount"],
          },
          { labelKey: "settings.account.beta", gate: "beta" },
          { labelKey: "common.timeBilling", gate: "timeBillingPreview" },
          {
            labelKey: "settings.account.betaActivity",
            gate: "activityPreview",
          },
          {
            labelKey: "settings.account.betaLocalAgents",
            gate: "agentsPreview",
          },
          { labelKey: "settings.account.betaInbox", gate: "beta" },
        ],
      },
      {
        type: "page",
        to: "/settings/account/notifications",
        labelKey: "notifications.title",
        finds: [
          { labelKey: "settings.account.chatNotifications" },
          { labelKey: "notifications.preferences.thisBrowser" },
        ],
      },
      {
        type: "page",
        to: "/settings/account/security",
        labelKey: "settings.menu.signIn",
        finds: [
          { labelKey: "settings.account.signInMethods.title" },
          {
            labelKey: "settings.account.twoFactor.authenticatorApp",
            names: ["2FA", "MFA"],
            words: [
              "settings.organization.twoFactor.title",
              "settings.words.twoStep",
            ],
          },
          {
            labelKey: "settings.account.security.devicesTitle",
            words: ["settings.words.sessions"],
          },
          {
            labelKey: "settings.account.security.emails.title",
            words: ["common.email"],
          },
          {
            labelKey: "settings.account.personalDataExportTitle",
            words: ["settings.words.export"],
          },
        ],
      },
      {
        type: "page",
        to: "/settings/account/connections",
        labelKey: "settings.connections.title",
        finds: [
          {
            labelKey: "agentSetup.title",
            shownAs: "settings.connections.connectedAppsTitle",
            names: ["Claude", "ChatGPT"],
          },
          {
            labelKey: "settings.connections.developerTitle",
            names: ["Claude Code", "Codex"],
          },
          { labelKey: "settings.connections.integrationsTitle" },
          {
            labelKey: "settings.connections.browseIntegrations",
            words: ["settings.connections.integrationsDescription"],
            gate: "addService",
          },
          {
            labelKey: "settings.connections.browserSiteAllowed",
            words: [
              "chat.approval.alwaysAllow",
              "catalogue.toolNames.webSearch",
              "settings.connections.permissions.search",
            ],
            gate: "alwaysAllowed",
          },
          {
            labelKey: "sharepoint.title",
            shownAs: "settings.connections.filesElsewhere",
            names: ["Microsoft 365"],
            gate: "sharepoint",
          },
          {
            labelKey: "settings.connections.connectedAppsTitle",
            words: [
              "settings.connections.accessLimit",
              "settings.connections.hasAccess",
              "settings.connections.restricted",
              "consent.unverifiedNamed",
              "consent.unverifiedExplanation",
            ],
          },
          {
            labelKey: "settings.connections.browserExtensionTitle",
            gate: "browserExtension",
          },
          {
            labelKey: "settings.connections.browserSitesTitle",
            gate: "browserSites",
          },
          { labelKey: "settings.connections.mcpTitle" },
          { labelKey: "settings.connections.cliTitle", names: ["CLI"] },
          {
            labelKey: "settings.account.security.desktopApp",
            words: ["settings.connections.computer"],
          },
        ],
      },
      {
        type: "page",
        to: "/settings/account/memory",
        labelKey: "memory.pageTitle",
        gate: "memory",
        finds: [{ labelKey: "memory.useInAnswers" }, ...MEMORY_TABS],
      },
    ],
  },
  {
    id: "organization",
    labelKey: "settings.menu.yourFirm",
    entries: [
      {
        type: "page",
        to: "/settings/organization/general",
        labelKey: "admin.general",
        finds: [
          { labelKey: "settings.organization.logo" },
          { labelKey: "common.name" },
          { labelKey: "settings.organization.citationStyle.title" },
          {
            labelKey: "settings.organization.practiceCountries",
            words: [
              "common.country",
              "settings.organization.practiceJurisdictions",
            ],
            names: ["Jurisdiction"],
          },
          { labelKey: "settings.organization.timeZone.title" },
          {
            labelKey: "settings.organization.notificationDetails.title",
            words: [
              "settings.organization.privacyAndDetails",
              "notifications.title",
            ],
          },
          {
            labelKey: "settings.organization.dataBoxes.title",
            gate: "dataBoxes",
          },
          {
            labelKey: "settings.organization.supportId",
            names: ["Handle"],
            words: [
              "settings.words.webAddress",
              "settings.organization.slug.title",
              "admin.organizationId",
              "settings.organization.handleAndId",
            ],
          },
          {
            labelKey: "admin.leaveOrganization",
            shownAs: "settings.organization.accessSummary",
            landOnRow: true,
            words: ["settings.organization.leaveOnly"],
          },
          {
            labelKey: "admin.auditArchiveRequest",
            shownAs: "settings.organization.activityLog",
            gate: "deleteOrganization",
          },
          {
            labelKey: "admin.deleteOrganization",
            gate: "deleteOrganization",
            words: [
              "settings.organization.organizationData",
              "settings.organization.leaveOrDelete",
            ],
          },
        ],
      },
      {
        type: "page",
        to: "/settings/organization/members",
        labelKey: "common.members",
        words: [
          "knowledge.agentSkills.monitor.seriesUsers",
          "settings.words.invitation",
          "organization.invitations.invitePeople",
        ],
        finds: [
          {
            labelKey: "common.role",
            words: ["settings.words.roles", "chat.localRun.permissions"],
          },
          {
            labelKey: "organization.members.billingAccess",
            gate: "memberBillingAccess",
          },
          { labelKey: "settings.organization.aiClientsPolicy" },
          { labelKey: "settings.organization.knowhowGroups" },
        ],
      },
      {
        type: "group",
        to: "/settings/organization/security",
        labelKey: "settings.account.security.title",
        sections: [
          {
            labelKey: "settings.menu.signingIn",
            pages: [
              {
                to: "/settings/organization/two-factor",
                labelKey: "settings.organization.twoFactor.title",
                names: ["2FA", "MFA"],
                words: ["settings.words.twoStep"],
                finds: [],
              },
              {
                to: "/settings/organization/sso",
                labelKey: "settings.organization.sso.title",
                names: ["SAML", "OIDC"],
                finds: [
                  {
                    labelKey: "settings.organization.autoConnect.title",
                    words: ["settings.organization.autoConnect.separateAccess"],
                  },
                  {
                    labelKey: "settings.organization.sso.domains.title",
                    // Its name until a provider is connected.
                    shownAs: "settings.organization.sso.overview.domainTitle",
                  },
                  {
                    labelKey:
                      "settings.organization.sso.active.provisioningTitle",
                    gate: "ssoProvider",
                  },
                  {
                    labelKey: "settings.organization.sso.active.seatLimitLabel",
                    gate: "ssoProvider",
                  },
                  {
                    labelKey: "settings.organization.sso.active.signInLink",
                    gate: "ssoProvider",
                  },
                  {
                    labelKey: "settings.organization.sso.active.firstSignIn",
                    gate: "ssoProvider",
                  },
                  {
                    labelKey: "settings.organization.sso.active.scimTitle",
                    gate: "ssoProvider",
                  },
                ],
              },
            ],
          },
          {
            labelKey: "feedback.whatHappened",
            pages: [
              {
                to: "/settings/organization/audit-logs",
                labelKey: "settings.organization.auditLogs",
                words: ["settings.words.audit"],
                finds: [],
              },
            ],
          },
        ],
      },
      {
        type: "group",
        to: "/settings/organization/ai",
        labelKey: "admin.ai",
        sections: [
          {
            labelKey: "settings.organization.aiPage.runs",
            pages: [
              {
                to: "/settings/organization/models",
                labelKey: "admin.modelsAndProviders",
                finds: [
                  {
                    labelKey: "organization.aiConfig.providersPanel",
                    names: [
                      "OpenAI",
                      "ChatGPT",
                      "Anthropic",
                      "Claude",
                      "Gemini",
                      "Mistral",
                    ],
                    words: [
                      "organization.aiConfig.apiKey",
                      "organization.aiConfig.yourAI",
                      "organization.aiConfig.modelsByTask",
                      "organization.aiConfig.fromStella",
                      "organization.aiConfig.ownProvider",
                    ],
                    gate: "providerSettings",
                  },
                  {
                    labelKey: "settings.organization.aiPage.services",
                    names: ["DeepL", "Tavily", "Jina"],
                    words: [
                      "workspaces.overview.activity.targets.translation",
                      "settings.organization.aiPage.translateDocuments",
                      "settings.organization.aiPage.searchWeb",
                      "settings.organization.aiPage.readPages",
                    ],
                    gate: "providerSettings",
                  },
                  {
                    labelKey: "organization.aiInstructions.title",
                    gate: "providerSettings",
                  },
                  {
                    labelKey: "settings.organization.lawSuggestions.title",
                    gate: "providerSettings",
                  },
                  {
                    labelKey: "settings.organization.localRuns.title",
                    gate: "localRuns",
                  },
                  {
                    labelKey: "settings.organization.desktopAIActions.title",
                  },
                  {
                    labelKey: "settings.organization.documentProcessing.title",
                    names: ["OCR"],
                    gate: "providerSettings",
                  },
                  {
                    labelKey: "settings.organization.memoryExtraction.title",
                    gate: "memoryExtraction",
                  },
                  {
                    labelKey: "settings.organization.billingDrafts.title",
                    gate: "billing",
                  },
                ],
              },
              {
                to: "/settings/organization/tools",
                labelKey: "knowledge.sections.tools.title",
                finds: [{ labelKey: "admin.toolHints.other" }],
              },
            ],
          },
          {
            labelKey: "settings.menu.vocabulary",
            pages: [
              {
                to: "/settings/organization/anonymization",
                labelKey: "settings.organization.anonymization.title",
                finds: [
                  {
                    labelKey: "settings.organization.anonymization.listTitle",
                  },
                ],
              },
              {
                to: "/settings/organization/dictation",
                labelKey: "settings.organization.dictation.title",
                words: ["settings.words.microphone"],
                finds: [
                  { labelKey: "settings.organization.dictation.wordsTitle" },
                ],
              },
            ],
          },
        ],
      },
      {
        type: "group",
        to: "/settings/organization/matters",
        labelKey: "settings.menu.mattersAndDocuments",
        sections: [
          {
            labelKey: "settings.menu.numbersAndTypes",
            pages: [
              {
                to: "/settings/organization/matter-numbering",
                labelKey: "settings.organization.matterNumbering",
                finds: [
                  { labelKey: "organization.matterNumber.pattern" },
                  { labelKey: "organization.matterNumber.padding" },
                  { labelKey: "organization.matterNumber.showInTitle" },
                  {
                    labelKey: "organization.documentNaming.pattern",
                    words: ["sharepoint.save.fileName"],
                  },
                ],
              },
              {
                to: "/settings/organization/document-types",
                labelKey: "settings.organization.documentTypes.title",
                finds: [],
              },
            ],
          },
          {
            labelKey: "settings.menu.whereFilesLive",
            pages: [
              {
                to: "/settings/organization/sharepoint",
                labelKey: "sharepoint.title",
                gate: "sharepoint",
                finds: [],
              },
            ],
          },
        ],
      },
      {
        type: "page",
        to: "/settings/organization/billing",
        labelKey: "settings.menu.billing",
        gate: "billing",
        finds: [
          {
            labelKey: "billing.sellerProfiles.title",
            names: ["IBAN"],
            words: [
              "common.invoices",
              "common.currency",
              "settings.words.vatNumber",
              "common.vatId",
              "settings.words.bankAccount",
              "common.anonymizationLabels.address",
            ],
          },
          {
            labelKey: "billing.rates.rates",
            words: ["billing.rates.hourlyRate"],
          },
          { labelKey: "billing.codes.teamCodes" },
          { labelKey: "billing.vatRates.title" },
          {
            labelKey: "billing.numberSeries.title",
            words: ["common.invoices", "billing.invoices.invoiceNumber"],
          },
          {
            labelKey: "settings.organization.timePolicy.title",
            words: ["billing.approval.timeEntries"],
          },
          {
            labelKey: "settings.organization.timePolicy.minimumUnit",
            words: ["settings.words.rounding"],
          },
          { labelKey: "settings.organization.timePolicy.editWindow" },
          { labelKey: "settings.organization.timePolicy.lockedThrough" },
          { labelKey: "settings.organization.timePolicy.narrativeRequired" },
        ],
      },
      {
        type: "page",
        to: "/settings/organization/usage",
        detail: {
          to: "/settings/organization/activity",
          labelKey: "settings.organization.activity.firm",
          gate: "usage",
          finds: [{ labelKey: "settings.organization.activity.protect" }],
        },
        labelKey: "admin.planAndUsage",
        words: [
          "settings.words.subscription",
          "settings.words.price",
          "settings.words.prices",
          "settings.words.limit",
        ],
        gate: "usage",
        finds: [],
      },
    ],
  },
] as const;

type SettingsMenuGroup = (typeof SETTINGS_MENU)[number];
export type SettingsMenuEntry = SettingsMenuGroup["entries"][number];
export type SettingsGroupEntry = Extract<SettingsMenuEntry, { type: "group" }>;
export type SettingsGroupPath = SettingsGroupEntry["to"];
type SettingsPageEntry = Extract<SettingsMenuEntry, { type: "page" }>;

/** The rows of one grouped page, by its address. */
export type SettingsDetail<
  Group extends SettingsGroupPath = SettingsGroupPath,
> = Extract<
  SettingsGroupEntry,
  { to: Group }
>["sections"][number]["pages"][number];

type LinkedPage = Extract<SettingsPageEntry, { detail: unknown }>["detail"];
export type SettingsPagePath =
  LinkedPage["to"] | SettingsPageEntry["to"] | SettingsDetail["to"];
/** Every address the settings area has a page at. */
export type SettingsPath =
  LinkedPage["to"] | SettingsMenuEntry["to"] | SettingsDetail["to"];
/** The name of a page. */
export type SettingsPageLabelKey =
  | LinkedPage["labelKey"]
  | SettingsMenuEntry["labelKey"]
  | SettingsDetail["labelKey"];
/** The name of a page, or of a setting on one. */
export type SettingsLabelKey =
  | SettingsPageLabelKey
  | LinkedPage["finds"][number]["labelKey"]
  | SettingsPageEntry["finds"][number]["labelKey"]
  | SettingsDetail["finds"][number]["labelKey"];

/** A setting on a page, by the words the page shows for it. */
export type SettingsFind = SettingsWords & {
  labelKey: SettingsLabelKey;
  gate?: SettingsGate;
  /** Another name the page may show it by, found as well. */
  shownAs?: SettingsShownAsKey;
  /** A closed fold can have the same name as the action inside it.
   * In that case land on the row title alone, so the fold opens. */
  landOnRow?: boolean;
};

/** What people look for in the settings that has no setting here: `line` is
 *  one plain sentence that says where it is. */
export const SETTINGS_ELSEWHERE = [
  {
    labelKey: "auth.password",
    words: [],
    line: "settings.words.noPassword",
    opens: {
      type: "setting",
      to: "/settings/account/security",
      setting: "settings.account.signInMethods.title",
    },
  },
  {
    labelKey: "appearance.theme",
    words: ["appearance.title", "settings.words.darkMode"],
    line: "settings.words.inUserMenu",
    opens: { type: "nothing" },
  },
  {
    labelKey: "common.signOut",
    words: [],
    line: "settings.words.inUserMenu",
    opens: { type: "nothing" },
  },
  {
    labelKey: "common.letterhead.name",
    words: ["styleSets.compose.library"],
    line: "settings.words.inLibrary",
    opens: { type: "page", to: "/knowledge/styles" },
  },
  {
    labelKey: "navigation.templates",
    words: [],
    line: "settings.words.inLibrary",
    opens: { type: "page", to: "/knowledge/templates" },
  },
] as const satisfies readonly {
  labelKey: string;
  words: readonly string[];
  line: string;
  opens:
    | { type: "setting"; to: SettingsPath; setting: SettingsLabelKey }
    /** A page outside the settings. */
    | { type: "page"; to: `/knowledge/${string}` }
    /** Nothing to open from here: `line` says where it is. */
    | { type: "nothing" };
}[];

type Elsewhere = (typeof SETTINGS_ELSEWHERE)[number];
export type SettingsElsewhereLabelKey = Elsewhere["labelKey"];
export type SettingsLineKey = Elsewhere["line"];
export type SettingsElsewherePath = Extract<
  Elsewhere["opens"],
  { type: "page" }
>["to"];

type SettingsItem =
  | SettingsPageEntry
  | SettingsPageEntry["finds"][number]
  | SettingsDetail
  | SettingsDetail["finds"][number];

type SettingsShownAsKey = Extract<SettingsItem, { shownAs: string }>["shownAs"];

/** Every word the list names a setting by, beside its own name. */
export type SettingsWordKey =
  | SettingsShownAsKey
  | Extract<SettingsItem, { words: readonly string[] }>["words"][number]
  | Elsewhere["words"][number];

/** What else a page or a setting is found by. */
export type SettingsWords = {
  words?: readonly SettingsWordKey[] | undefined;
  names?: readonly string[] | undefined;
};

type SettingsCrumb = { labelKey: SettingsPageLabelKey; to: SettingsPath };

type SettingsPosition = {
  page: SettingsCrumb;
  /** The grouped page whose row opens this one. */
  parent?: SettingsCrumb;
};

const SETTINGS_POSITIONS: ReadonlyMap<string, SettingsPosition> = new Map(
  SETTINGS_MENU.flatMap(({ entries }) => [...entries]).flatMap((entry) => {
    const page = { labelKey: entry.labelKey, to: entry.to };
    const positions: [string, SettingsPosition][] = [[entry.to, { page }]];
    if (entry.type === "group") {
      for (const { pages } of entry.sections) {
        for (const { labelKey, to } of pages) {
          positions.push([to, { page: { labelKey, to }, parent: page }]);
        }
      }
    }
    if ("detail" in entry) {
      const { to, labelKey } = entry.detail;
      positions.push([to, { page: { to, labelKey }, parent: page }]);
    }
    return positions;
  }),
);

/** The settings page an address opens, itself or a part of it. */
export const settingsPositionAt = (
  pathname: string,
): SettingsPosition | undefined =>
  SETTINGS_POSITIONS.get(pathname) ??
  [...SETTINGS_POSITIONS].find(([to]) => pathname.startsWith(`${to}/`))?.[1];

/** Where a settings page is, for its crumbs, its title and the search. */
export const settingsPosition = (to: SettingsPath): SettingsPosition =>
  SETTINGS_POSITIONS.get(to) ?? panic(`No settings page at ${to}`);

/** The names on the way to a page, its own last. */
export const settingsPlace = (
  to: SettingsPath,
): readonly SettingsPageLabelKey[] => {
  const { page, parent } = settingsPosition(to);
  return parent === undefined
    ? [page.labelKey]
    : [parent.labelKey, page.labelKey];
};

const SETTINGS_FINDS: ReadonlyMap<string, readonly SettingsFind[]> = new Map(
  SETTINGS_MENU.flatMap(({ entries }) => [...entries])
    .flatMap((entry): { finds: readonly SettingsFind[]; to: string }[] =>
      entry.type === "group"
        ? entry.sections.flatMap(({ pages }) => [...pages])
        : [entry, ...("detail" in entry ? [entry.detail] : [])],
    )
    .map(({ finds, to }) => [to, finds]),
);

const earlierLinks = [
  [
    "settings.organization.practiceJurisdictions",
    "settings.organization.practiceCountries",
  ],
  ["settings.organization.slug.title", "settings.organization.supportId"],
  ["admin.organizationId", "settings.organization.supportId"],
  ["settings.account.preferredName", "settings.account.nameInWord"],
  ["settings.account.wordEditShortcut", "settings.account.initialsInWord"],
  ["settings.account.localePreferences", "settings.account.datesAndNumbers"],
] as const satisfies readonly (readonly [SettingsWordKey, SettingsLabelKey])[];

/** The setting an address points at (`#settings.account.beta`), if its page
 *  has it. */
export const settingAt = ({
  hash,
  pathname,
}: {
  hash: string;
  pathname: string;
}): SettingsLabelKey | undefined => {
  // Bookmarks made before Memory reused the shared scope labels.
  if (pathname === "/settings/account/memory") {
    if (hash === "memory.tabs.mine") {
      return "common.you";
    }
    if (hash === "memory.tabs.matter") {
      return "common.matter";
    }
    if (hash === "memory.tabs.firm") {
      return "settings.menu.yourFirm";
    }
  }
  const target =
    earlierLinks.find(([previous]) => previous === hash)?.[1] ?? hash;
  return SETTINGS_FINDS.get(pathname)?.find(
    ({ labelKey }) => labelKey === target,
  )?.labelKey;
};

/** Every name the page may show a setting by. */
export const settingTitles = ({
  pathname,
  setting,
}: {
  pathname: string;
  setting: SettingsLabelKey;
}): readonly (SettingsLabelKey | SettingsShownAsKey)[] => {
  const match = SETTINGS_FINDS.get(pathname)?.find(
    ({ labelKey }) => labelKey === setting,
  );
  const shownAs = match?.shownAs;
  if (shownAs === undefined) {
    return [setting];
  }
  return match?.landOnRow === true ? [shownAs] : [setting, shownAs];
};

/** A grouped page's name and sections. */
export const settingsGroup = (to: SettingsGroupPath): SettingsGroupEntry =>
  SETTINGS_MENU.flatMap(({ entries }) => [...entries])
    .filter((entry) => entry.type === "group")
    .find((entry) => entry.to === to) ?? panic(`No settings group at ${to}`);
