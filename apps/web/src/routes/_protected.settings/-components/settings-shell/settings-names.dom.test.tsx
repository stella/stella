import type { ComponentType } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";
import path from "node:path";
import * as v from "valibot";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";
import type { TranslationKey } from "@/i18n/types";
import { ALL_OPEN } from "@/routes/_protected.settings/-components/settings-shell/settings-nav.test-fixtures";

GlobalRegistrator.register({
  url: "http://localhost:3000/settings/account/profile",
  width: 1280,
});
Object.assign(import.meta.env, {
  VITE_API_URL: "http://localhost:3001",
  VITE_FEATURE_USAGE: "true",
});

const testing = await import("@testing-library/react");
const router = await import("@tanstack/react-router");
const { QueryClient } = await import("@tanstack/react-query");
const { createTranslator, IntlProvider } = await import("use-intl");
const { PendingCacheScope } = await import("@/components/pending-cache");
const { PendingTextIntlScope } = await import("@/components/pending-text");
const { rootKeys } = await import("@/lib/account/auth-query-keys.logic");
const { SETTINGS_MENU, settingsPlace } =
  await import("@/routes/_protected.settings/-components/settings-shell/settings-map.logic");
const { activeSettingsEntry, settingsNavGroups } =
  await import("@/routes/_protected.settings/-components/settings-shell/settings-nav");

afterEach(() => {
  testing.cleanup();
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const t = createTranslator({ locale: "en", messages });

const GROUPS = settingsNavGroups(ALL_OPEN);

const PAGES = SETTINGS_MENU.flatMap(({ entries }) => [...entries]).flatMap(
  (entry) =>
    entry.type === "group"
      ? [
          entry.to,
          ...entry.sections.flatMap(({ pages }) => pages.map(({ to }) => to)),
        ]
      : [entry.to, ...("detail" in entry ? [entry.detail.to] : [])],
);

const routeModule = v.object({
  Route: v.object({
    options: v.object({
      pendingComponent: v.custom<ComponentType>(
        (value) => typeof value === "function",
      ),
      staticData: v.object({
        presentation: v.object({
          breadcrumb: v.object({
            labelKey: v.custom<TranslationKey>(
              (value) => typeof value === "string",
            ),
          }),
        }),
      }),
    }),
  }),
});

/** A page's own route file, found by its address. */
const routeAt = async (to: string) => {
  const file = `${to.replace("/settings/", "").replace("/", ".")}.tsx`;
  const module: unknown = await import(
    path.resolve(import.meta.dir, "../..", file)
  );
  return v.parse(routeModule, module).Route;
};

// The menu, the trail above the page and the page's heading are drawn by three
// owners; whoever follows the menu's word finds the same one on the page.
test.each(PAGES)(
  "%s has one name in the menu, the trail and its title",
  async (to) => {
    const name = t(settingsPlace(to).at(-1) ?? "common.settings");
    const active = activeSettingsEntry(GROUPS, to);
    expect(active === undefined ? undefined : t(active.pageLabelKey)).toBe(
      name,
    );
    if (active?.entry?.id === to) {
      expect(t(active.entry.labelKey)).toBe(name);
    }

    const { pendingComponent: Page, staticData } = (await routeAt(to)).options;
    expect(t(staticData.presentation.breadcrumb.labelKey)).toBe(name);

    const appRouter = router.createRouter({
      history: router.createMemoryHistory({ initialEntries: [to] }),
      isServer: false,
      routeTree: router.createRootRoute({
        component: () => <Page />,
        notFoundComponent: () => <Page />,
      }),
    });
    await appRouter.load();
    // An organization page names itself to a member who manages it.
    const client = new QueryClient();
    client.setQueryData(rootKeys.role, "owner");
    const view = testing.render(
      <IntlProvider locale="en" messages={messages}>
        <PendingTextIntlScope formattingLocale="en">
          <PendingCacheScope client={client}>
            <router.RouterProvider router={appRouter} />
          </PendingCacheScope>
        </PendingTextIntlScope>
      </IntlProvider>,
    );
    const heading = await view.findByRole("heading", { level: 1 });
    expect(heading.textContent).toBe(name);
  },
);
