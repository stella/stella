import { renderToStaticMarkup } from "react-dom/server";

import { DirectionProvider } from "@base-ui/react/direction-provider";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, test } from "bun:test";
import { IntlProvider } from "use-intl";

import { InspectorRailGroup } from "@/components/inspector/inspector-group-rail";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import { FormattingProvider } from "@/i18n/formatting-context";
import ar from "@/i18n/langs/ar.json";
import en from "@/i18n/langs/en.json";
import { AuthenticatedUserProvider } from "@/lib/authenticated-user-context";

afterEach(() => {
  useInspectorTabsStore.setState(useInspectorTabsStore.getInitialState(), true);
});

// The disclosure's own panel, found through the button's aria-controls, so
// hidden elements elsewhere in the rail (menu anchors) do not count.
const controlledPanelTag = (markup: string): string => {
  const id = /aria-controls="([^"]+)"/u.exec(markup)?.[1];
  if (id === undefined) {
    throw new Error("disclosure button has no aria-controls");
  }
  const at = markup.indexOf(` id="${id}"`);
  if (at === -1) {
    throw new Error(`no element with id ${id}`);
  }
  return markup.slice(markup.lastIndexOf("<", at), markup.indexOf(">", at) + 1);
};

describe("Inspector group disclosure", () => {
  test.each(["en", "ar"])(
    "%s: collapsing preserves the active document and exposes an accessible disclosure",
    (locale) => {
      const store = useInspectorTabsStore.getState();
      store.openTask({
        taskId: "deadline",
        workspaceId: "matter-1",
        label: "Filing deadline",
      });
      store.toggleGroupCollapsed("matter:matter-1");
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const render = () =>
        renderToStaticMarkup(
          <IntlProvider
            locale={locale}
            messages={locale === "ar" ? ar : en}
            timeZone="Europe/Prague"
          >
            <FormattingProvider locale={locale} timeZone="Europe/Prague">
              <DirectionProvider direction={locale === "ar" ? "rtl" : "ltr"}>
                <QueryClientProvider client={queryClient}>
                  <AuthenticatedUserProvider
                    user={{
                      id: "test-user",
                      activeOrganizationId: "test-org",
                      email: "inspector@example.test",
                      image: null,
                      name: "Test",
                      preferredName: null,
                      timezoneId: "Europe/Prague",
                      wordEditShortcut: null,
                    }}
                  >
                    <InspectorRailGroup
                      activeId={useInspectorTabsStore.getState().activeId}
                      collapsed={useInspectorTabsStore
                        .getState()
                        .collapsedGroupIds.includes("matter:matter-1")}
                      group={{
                        id: "matter:matter-1",
                        type: "matter",
                        workspaceId: "matter-1",
                        name: "Novák",
                        color: "--option-blue",
                      }}
                      tabs={useInspectorTabsStore.getState().tabs}
                    >
                      <button type="button">
                        {useInspectorTabsStore.getState().tabs.at(0)?.label}
                      </button>
                    </InspectorRailGroup>
                  </AuthenticatedUserProvider>
                </QueryClientProvider>
              </DirectionProvider>
            </FormattingProvider>
          </IntlProvider>,
        );
      const collapsed = render();
      expect(collapsed).toContain('aria-expanded="false"');
      expect(collapsed).toContain("aria-controls=");
      expect(collapsed).toContain(
        locale === "ar"
          ? 'aria-label="توسيع Novák"'
          : 'aria-label="Expand Novák"',
      );
      expect(controlledPanelTag(collapsed)).toContain('hidden=""');
      expect(useInspectorTabsStore.getState().activeId).toBe("deadline");
      store.setActive("deadline");
      const expanded = render();
      expect(expanded).toContain('aria-expanded="true"');
      expect(expanded).toContain(
        locale === "ar"
          ? 'aria-label="طي Novák"'
          : 'aria-label="Collapse Novák"',
      );
      expect(controlledPanelTag(expanded)).not.toContain('hidden=""');
      expect(expanded).toContain("Filing deadline");
      queryClient.clear();
    },
  );
});
