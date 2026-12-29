import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, describe, expect, test } from "bun:test";

import type { NotificationKind } from "@stll/api-contract/notifications";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";
import { featureEnrolmentsKey } from "@/queries/feature-enrolments-key.logic";

GlobalRegistrator.register({
  url: "http://localhost:3000/settings/account/profile",
  width: 1280,
});
// Beta availability otherwise reads the request host through the server
// runtime; the deployment switch decides it here.
Object.assign(import.meta.env, { VITE_BETA_FEATURES_ENABLED: "true" });

const testing = await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { PendingTextIntlScope } = await import("@/components/pending-text");
const { getWorkspacePrimaryNavItems, SIDEBAR_BELL } =
  await import("@/components/workspace-primary-nav");
const {
  SETTINGS_NAV_ITEM_CLASS,
  SETTINGS_NAV_SECTION_LABEL_CLASS,
  SettingsChromeScope,
  SettingsPagePending,
} =
  await import("@/routes/_protected.settings/-components/settings-shell/settings-shell.pending");
const { SETTINGS_ENTRY_ICONS } =
  await import("@/routes/_protected.settings/-components/settings-shell/settings-icons.logic");
const { SETTINGS_MENU } =
  await import("@/routes/_protected.settings/-components/settings-shell/settings-map.logic");
const { AIGroupPending, MattersGroupPending, SecurityGroupPending } =
  await import("@/routes/_protected.settings/-components/settings-shell/settings-group.pending");
const { ProfilePending } =
  await import("@/routes/_protected.settings/-account.profile.pending");
const { NotificationsPending } =
  await import("@/routes/_protected.settings/-account.notifications.pending");
const { env } = await import("@/env");
const { listedNotificationKinds, NOTIFICATION_KINDS } =
  await import("@stll/api-contract/notifications");
const { NOTIFICATION_CHANNEL_LABELS, NOTIFICATION_KIND_LABELS } =
  await import("@/lib/notifications/notification-kind-labels.logic");
const { SecurityPending } =
  await import("@/routes/_protected.settings/-account.security.pending");
const { ConnectionsPending } =
  await import("@/routes/_protected.settings/-account.connections.pending");
const { MemoryPending } =
  await import("@/routes/_protected.settings/-account.memory.pending");
const { AIConfigPending } =
  await import("@/routes/_protected.settings/-organization.models.pending");
const { AnonymizationPending } =
  await import("@/routes/_protected.settings/-organization.anonymization.pending");
const { OrganizationGeneralPending } =
  await import("@/routes/_protected.settings/-organization.general.pending");
const { MatterNumberingPending } =
  await import("@/routes/_protected.settings/-organization.matter-numbering.pending");
const { BillingSettingsPending } =
  await import("@/routes/_protected.settings/-organization.billing.pending");
const { QueryClient } = await import("@tanstack/react-query");
const { PendingCacheScope } = await import("@/components/pending-cache");
const { organizationSettingsKeys } =
  await import("@/queries/organization-settings");
const { rootKeys } = await import("@/lib/account/auth-query-keys.logic");

afterEach(() => {
  testing.cleanup();
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

// The English text at a dotted message key.
const messageAt = (key: string): string => {
  let node: unknown = messages;
  for (const part of key.split(".")) {
    node =
      typeof node === "object" && node !== null
        ? Object.getOwnPropertyDescriptor(node, part)?.value
        : undefined;
  }
  if (typeof node !== "string") {
    throw new TypeError(`No English message at ${key}`);
  }
  return node;
};

const withIntl = (node: ReactNode) => (
  <IntlProvider locale="en" messages={messages}>
    <PendingTextIntlScope formattingLocale="en">{node}</PendingTextIntlScope>
  </IntlProvider>
);

/** The menu's rows, and the search field over them. */
const navRowCount = (container: HTMLElement) =>
  [
    ...container.querySelectorAll(
      ".bg-muted\\/30 span, .bg-muted\\/30 .lucide-search",
    ),
  ].filter(
    (element) =>
      element.matches(".lucide-search") ||
      element.className === SETTINGS_NAV_ITEM_CLASS,
  ).length;

/** Under a member whose role is known to manage the organization. */
const asManager = (node: ReactNode) => {
  const client = new QueryClient();
  client.setQueryData(rootKeys.role, "owner");
  return <PendingCacheScope client={client}>{node}</PendingCacheScope>;
};

const ungatedRows = (id: (typeof SETTINGS_MENU)[number]["id"]) =>
  SETTINGS_MENU.filter((group) => group.id === id).flatMap(({ entries }) =>
    [...entries].filter((entry) => !("gate" in entry)),
  ).length;
const UNGATED_ACCOUNT_ROWS = ungatedRows("you");
const UNGATED_ORGANIZATION_ROWS = ungatedRows("organization");
// The search field's own glyph.
const SEARCH_ROW = 1;

test("what the sidebar has a row for keeps the sidebar's icon in the menu", () => {
  const sidebar = getWorkspacePrimaryNavItems({
    includeInbox: true,
    includePublicLaw: true,
    includeTimesheets: true,
    publicKnowledge: false,
  });
  const matters = sidebar.find(({ id }) => id === "matters");
  expect(matters?.icon).toBe(
    SETTINGS_ENTRY_ICONS["/settings/organization/matters"],
  );
  expect(SIDEBAR_BELL.icon).toBe(
    SETTINGS_ENTRY_ICONS["/settings/account/notifications"],
  );
});

describe("a settings page's pending view", () => {
  test("drawn before the shell mounts, it brings the settings chrome around the page", () => {
    const view = testing.render(
      <SettingsPagePending area="account">
        <p data-testid="page" />
      </SettingsPagePending>,
    );
    expect(view.getByTestId("page").closest("section") !== null).toBe(true);
    // The account rows every member sees, under the search.
    expect(navRowCount(view.container)).toBe(UNGATED_ACCOUNT_ROWS + SEARCH_ROW);
    // Painted before intl: no label text, only its bars.
    expect(view.container.textContent).toBe("");
  });

  test("an organization page's chrome adds the organization's sections", () => {
    const view = testing.render(
      withIntl(
        asManager(
          <SettingsPagePending area="organization">
            <p data-testid="page" />
          </SettingsPagePending>,
        ),
      ),
    );
    // The search and the account rows, then every organization row
    // its managers see whatever the organization's features.
    expect(UNGATED_ORGANIZATION_ROWS > 0).toBe(true);
    expect(navRowCount(view.container)).toBe(
      UNGATED_ACCOUNT_ROWS + SEARCH_ROW + UNGATED_ORGANIZATION_ROWS,
    );
    const captions = [...view.container.querySelectorAll("div")]
      .filter(({ className }) => className === SETTINGS_NAV_SECTION_LABEL_CLASS)
      .map((caption) => caption.textContent);
    expect(captions).toEqual([
      messages.common.you,
      messages.settings.menu.yourFirm,
    ]);
  });

  test("inside the live shell, it is the page alone", () => {
    const view = testing.render(
      <SettingsChromeScope>
        <SettingsPagePending area="account">
          <p data-testid="page" />
        </SettingsPagePending>
      </SettingsChromeScope>,
    );
    expect(view.getByTestId("page").parentElement === view.container).toBe(
      true,
    );
    expect(navRowCount(view.container)).toBe(0);
  });
});

describe("the account pages' pending views", () => {
  const views = {
    connections: ConnectionsPending,
    memory: MemoryPending,
    profile: ProfilePending,
    security: SecurityPending,
  } as const;

  for (const [name, View] of Object.entries(views)) {
    test(`${name}: before intl, the page reserves a heading and content without live controls`, () => {
      const view = testing.render(
        <SettingsChromeScope>
          <View />
        </SettingsChromeScope>,
      );
      expect(view.getByRole("heading", { level: 1 }).textContent).toBe("");
      expect(view.getAllByRole("list").length).toBeGreaterThan(0);
      expect(view.queryAllByRole("switch")).toHaveLength(0);
      expect(view.queryAllByRole("button")).toHaveLength(0);
    });

    test(`${name}: the real heading, and no loading line where content belongs`, () => {
      const view = testing.render(
        withIntl(
          <SettingsChromeScope>
            <View />
          </SettingsChromeScope>,
        ),
      );
      const heading = view.getByRole("heading", { level: 1 });
      expect(heading.textContent.length > 0).toBe(true);
      expect(view.container.textContent.includes(messages.common.loading)).toBe(
        false,
      );
    });
  }

  const pendingProfile = (ids: readonly string[]) => {
    const client = new QueryClient();
    const caller = { userId: "user", organizationId: "organization" };
    client.setQueryData(rootKeys.session, {
      user: { id: caller.userId },
      session: { activeOrganizationId: caller.organizationId },
    });
    client.setQueryData(featureEnrolmentsKey(caller), {
      features: ids.map((featureId) => ({ featureId })),
    });
    return testing.render(
      withIntl(
        <PendingCacheScope client={client}>
          <SettingsChromeScope>
            <ProfilePending />
          </SettingsChromeScope>
        </PendingCacheScope>,
      ),
    );
  };
  test("Profile only reserves rows for the previews offered to this member", () => {
    const view = pendingProfile(["local-agents"]);
    expect(view.queryByText(messages.common.timeBilling)).toBeNull();
    expect(view.queryByText(messages.settings.account.betaActivity)).toBeNull();
    expect(
      view.getByText(messages.settings.account.betaLocalAgents),
    ).toBeDefined();
  });
  test("profile: the sections' titles in the page's order, chat as rows", () => {
    const view = pendingProfile([
      "time-billing",
      "activity-timeline",
      "local-agents",
    ]);
    const titles = [...view.getAllByRole("heading", { level: 2 })].map(
      (title) => title.textContent,
    );
    expect(titles).toEqual([
      messages.settings.account.documentsAndChat,
      messages.settings.account.beta,
    ]);
    const labels = [
      ...view.container.querySelectorAll('[data-slot="settings-row-title"]'),
    ].map((e) => e.textContent);
    expect(labels).toEqual([
      messages.common.displayName,
      messages.common.language,
      messages.settings.organization.timeZone.title,
      messages.settings.account.nameInWord,
      messages.settings.account.initialsInWord,
      messages.settings.account.chatTechnicalDetails,
      messages.common.timeBilling,
      messages.settings.account.betaActivity,
      messages.settings.account.betaLocalAgents,
      messages.settings.account.betaInbox,
      messages.settings.account.deleteAccount,
    ]);
    expect(
      view.getByText(messages.settings.account.datesAndNumbers),
    ).toBeDefined();
  });
  test("notifications: every listed kind once, in order, with its three channels, then this browser", () => {
    const listed = listedNotificationKinds({ inbox: env.VITE_FEATURE_INBOX });
    const view = testing.render(
      withIntl(
        <SettingsChromeScope>
          <NotificationsPending />
        </SettingsChromeScope>,
      ),
    );
    const text = view.container.textContent;
    const labelled = (kind: NotificationKind) =>
      text.includes(messageAt(NOTIFICATION_KIND_LABELS[kind].title));
    expect(NOTIFICATION_KINDS.filter(labelled).toSorted()).toEqual(
      listed.toSorted(),
    );
    const positions = listed.map((kind) =>
      text.indexOf(messageAt(NOTIFICATION_KIND_LABELS[kind].title)),
    );
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect(positions).toEqual(positions.toSorted((a, b) => a - b));
    for (const label of Object.values(NOTIFICATION_CHANNEL_LABELS)) {
      expect(text).toContain(messageAt(label));
    }
    expect(
      view.getAllByRole("heading", { hidden: true }).at(-1)?.textContent,
    ).toBe(messages.notifications.preferences.thisBrowser);
    expect(
      view.container.querySelectorAll('[data-slot="checkbox-face"]').length,
    ).toBe(listed.length * Object.keys(NOTIFICATION_CHANNEL_LABELS).length);
  });
});

describe("the organization forms' pending views", () => {
  const views = {
    ai: AIConfigPending,
    anonymization: AnonymizationPending,
    "ai, grouped": AIGroupPending,
    general: OrganizationGeneralPending,
    "matter numbering": MatterNumberingPending,
    "matters and documents": MattersGroupPending,
    security: SecurityGroupPending,
    billing: BillingSettingsPending,
  } as const;

  for (const [name, View] of Object.entries(views)) {
    test(`${name}: the real heading, and no loading line where content belongs`, () => {
      const view = testing.render(
        withIntl(
          asManager(
            <SettingsChromeScope>
              <View />
            </SettingsChromeScope>,
          ),
        ),
      );
      const heading = view.getByRole("heading", { level: 1 });
      expect(heading.textContent.length > 0).toBe(true);
      expect(view.container.textContent.includes(messages.common.loading)).toBe(
        false,
      );
      // Inside the live shell: the page alone, no second navigation.
      expect(navRowCount(view.container)).toBe(0);
    });

    test(`${name}: names nothing of the organization until the role is known`, () => {
      const pending = (role?: string) => {
        const client = new QueryClient();
        if (role !== undefined) {
          client.setQueryData(rootKeys.role, role);
        }
        return withIntl(
          <PendingCacheScope client={client}>
            <View />
          </PendingCacheScope>,
        );
      };
      const account = testing.render(
        withIntl(
          <SettingsPagePending area="account">
            <span />
          </SettingsPagePending>,
        ),
      ).container.textContent;
      expect(account).toContain(messages.common.profile);
      for (const role of [undefined, "member"]) {
        const view = testing.render(pending(role));
        expect(view.container.textContent).toBe(account);
        expect(navRowCount(view.container)).toBe(
          UNGATED_ACCOUNT_ROWS + SEARCH_ROW + UNGATED_ORGANIZATION_ROWS,
        );
      }
      expect(testing.render(pending("owner")).container.textContent).toContain(
        messages.settings.menu.yourFirm,
      );
    });

    test(`${name}: drawn before intl, the organization's chrome and no text`, () => {
      const view = testing.render(<View />);
      expect(navRowCount(view.container)).toBe(
        UNGATED_ACCOUNT_ROWS + SEARCH_ROW + UNGATED_ORGANIZATION_ROWS,
      );
      expect(view.container.textContent).toBe("");
    });
  }
});

describe("the AI page's pending view and the organization's features", () => {
  const verificationTitle =
    messages.settings.organization.verificationDecisionModel.title;
  const memoryTitle = messages.settings.organization.memoryExtraction.title;

  const renderWithCache = (featureIds: readonly string[] | null) => {
    const client = new QueryClient();
    client.setQueryData(rootKeys.role, "owner");
    client.setQueryData(rootKeys.session, {
      user: { id: "user-a" },
      session: { activeOrganizationId: "org-a" },
    });
    if (featureIds !== null) {
      client.setQueryData(
        organizationSettingsKeys.byCaller({
          organizationId: "org-a",
          userId: "user-a",
        }),
        {
          declaredFeatureIds: [...featureIds],
          capabilities: Object.fromEntries(
            featureIds.map((id) => [id, { status: "enabled" }]),
          ),
          deploymentFeatures: {},
        },
      );
    }
    return testing.render(
      withIntl(
        <PendingCacheScope client={client}>
          <SettingsChromeScope>
            <AIConfigPending />
          </SettingsChromeScope>
        </PendingCacheScope>,
      ),
    );
  };

  test("draws the cards of the features the cached settings admit", () => {
    const view = renderWithCache([
      "list-verification",
      "legal-lists",
      "ai-memory",
    ]);
    expect(view.container.textContent.includes(verificationTitle)).toBe(true);
    expect(view.container.textContent.includes(memoryTitle)).toBe(true);
  });

  test("leaves them out with nothing cached", () => {
    const view = renderWithCache(null);
    expect(view.container.textContent.includes(verificationTitle)).toBe(false);
    expect(view.container.textContent.includes(memoryTitle)).toBe(false);
  });
});
