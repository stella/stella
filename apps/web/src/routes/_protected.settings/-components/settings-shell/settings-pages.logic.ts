import type {
  SettingsGroupEntry,
  SettingsMenuEntry,
  SettingsPageLabelKey,
  SettingsPath,
} from "@/routes/_protected.settings/-components/settings-shell/settings-map.logic";

/*
 * Each settings page's name and the page it is opened from, for the crumbs
 * and titles that every route declares. Those are part of the app's first
 * load, so they read this table and not the settings map, which also holds
 * all the search words.
 *
 * The map stays the one list: the types below take every address, name and
 * parent from it, so a page that is missing here, or named or placed another
 * way, does not compile.
 */

type DetailedEntry = Extract<SettingsMenuEntry, { detail: unknown }>;

/** One member for each page, so a name belongs to its own address. */
type Opened<Page, Parent> = Page extends unknown
  ? { page: Page; parent: Parent }
  : never;
type GroupedPage<Group> = Group extends SettingsGroupEntry
  ? Opened<Group["sections"][number]["pages"][number], Group["to"]>
  : never;
type DetailPage<Entry> = Entry extends DetailedEntry
  ? Opened<Entry["detail"], Entry["to"]>
  : never;

type OpenedPage = GroupedPage<SettingsGroupEntry> | DetailPage<DetailedEntry>;

type SettingsPages = {
  [Entry in SettingsMenuEntry as Entry["to"]]: { labelKey: Entry["labelKey"] };
} & {
  [Entry in OpenedPage as Entry["page"]["to"]]: {
    labelKey: Entry["page"]["labelKey"];
    parent: Entry["parent"];
  };
};

const SETTINGS_PAGES: SettingsPages = {
  "/settings/account/profile": {
    labelKey: "common.profile",
  },
  "/settings/account/activity": {
    labelKey: "settings.organization.activity.own",
    parent: "/settings/account/profile",
  },
  "/settings/account/notifications": {
    labelKey: "notifications.title",
  },
  "/settings/account/security": {
    labelKey: "settings.menu.signIn",
  },
  "/settings/account/connections": {
    labelKey: "settings.connections.title",
  },
  "/settings/account/memory": {
    labelKey: "memory.pageTitle",
  },
  "/settings/organization/general": {
    labelKey: "admin.general",
  },
  "/settings/organization/members": {
    labelKey: "common.members",
  },
  "/settings/organization/security": {
    labelKey: "settings.account.security.title",
  },
  "/settings/organization/two-factor": {
    labelKey: "settings.organization.twoFactor.title",
    parent: "/settings/organization/security",
  },
  "/settings/organization/sso": {
    labelKey: "settings.organization.sso.title",
    parent: "/settings/organization/security",
  },
  "/settings/organization/audit-logs": {
    labelKey: "settings.organization.auditLogs",
    parent: "/settings/organization/security",
  },
  "/settings/organization/ai": {
    labelKey: "admin.ai",
  },
  "/settings/organization/models": {
    labelKey: "admin.modelsAndProviders",
    parent: "/settings/organization/ai",
  },
  "/settings/organization/tools": {
    labelKey: "knowledge.sections.tools.title",
    parent: "/settings/organization/ai",
  },
  "/settings/organization/anonymization": {
    labelKey: "settings.organization.anonymization.title",
    parent: "/settings/organization/ai",
  },
  "/settings/organization/dictation": {
    labelKey: "settings.organization.dictation.title",
    parent: "/settings/organization/ai",
  },
  "/settings/organization/matters": {
    labelKey: "settings.menu.mattersAndDocuments",
  },
  "/settings/organization/matter-numbering": {
    labelKey: "settings.organization.matterNumbering",
    parent: "/settings/organization/matters",
  },
  "/settings/organization/document-types": {
    labelKey: "settings.organization.documentTypes.title",
    parent: "/settings/organization/matters",
  },
  "/settings/organization/sharepoint": {
    labelKey: "sharepoint.title",
    parent: "/settings/organization/matters",
  },
  "/settings/organization/billing": {
    labelKey: "settings.menu.billing",
  },
  "/settings/organization/usage": {
    labelKey: "admin.planAndUsage",
  },
  "/settings/organization/activity": {
    labelKey: "settings.organization.activity.firm",
    parent: "/settings/organization/usage",
  },
};

type SettingsCrumb = { labelKey: SettingsPageLabelKey; to: SettingsPath };

export type SettingsPosition = {
  page: SettingsCrumb;
  /** The grouped page whose row opens this one. */
  parent?: SettingsCrumb;
};

/** Where a settings page is, for its crumbs, its title and the search. */
export const settingsPosition = (to: SettingsPath): SettingsPosition => {
  const entry = SETTINGS_PAGES[to];
  const page = { labelKey: entry.labelKey, to };
  return "parent" in entry
    ? {
        page,
        parent: {
          labelKey: SETTINGS_PAGES[entry.parent].labelKey,
          to: entry.parent,
        },
      }
    : { page };
};
