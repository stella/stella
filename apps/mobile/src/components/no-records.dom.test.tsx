import type { ReactNode } from "react";

import { plugin } from "bun";
import { afterAll, expect, mock, test } from "bun:test";
import { fileURLToPath } from "node:url";

import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

registerDomEnvironment({ url: "http://localhost:3000/" });

const Shown = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
const Nothing = () => null;
// The phone's bundler picks the native list behind this name; bun, the web's.
plugin({
  name: "native-list",
  setup: (build) => {
    build.onResolve({ filter: /^@stll\/ui\/list$/u }, () => ({
      path: fileURLToPath(
        new URL(
          "../../../../packages/ui/src/components/list.native.tsx",
          import.meta.url,
        ),
      ),
    }));
  },
});
void mock.module("react-native", () => ({
  ActivityIndicator: Nothing,
  I18nManager: { isRTL: false },
  Image: Nothing,
  Platform: {
    OS: "ios",
    select: (values: Record<string, unknown>) => values["ios"],
  },
  Pressable: Shown,
  StyleSheet: { create: (styles: unknown) => styles },
  Text: Shown,
  View: Shown,
  useColorScheme: () => "light",
  useWindowDimensions: () => ({ fontScale: 1, height: 800, width: 400 }),
}));
void mock.module("react-native-svg", () => ({
  default: Nothing,
  Circle: Nothing,
  ClipPath: Nothing,
  Defs: Nothing,
  Ellipse: Nothing,
  G: Nothing,
  Line: Nothing,
  LinearGradient: Nothing,
  Path: Nothing,
  Polygon: Nothing,
  Polyline: Nothing,
  RadialGradient: Nothing,
  Rect: Nothing,
  Stop: Nothing,
  Svg: Nothing,
}));
void mock.module("expo-router", () => ({
  useRouter: () => ({ push: () => undefined }),
}));
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { IntlProvider } = await import("use-intl");
const { NoMatters } = await import("@/components/no-matters");
const { NoTasks } = await import("@/components/no-tasks");
const { default: messages } = await import("@/i18n/langs/en.json");

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

afterAll(async () => {
  await unregisterDomEnvironment();
});

const { firstUse, matters, search, tasks } = messages;
const NO_MATCH = `${search.noResultsTitle}${search.noResults.replace("{query}", "rent")}`;

const shown = async (page: ReactNode) => {
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        {page}
      </IntlProvider>,
    );
  });
  const text = container.textContent;
  const headings = [
    ...container.querySelectorAll('[accessibilityrole="header"]'),
  ].map((heading) => heading.textContent);
  await act(async () => {
    root.unmount();
  });
  return { headings, text };
};
const textOf = async (page: ReactNode) => (await shown(page)).text;

test.each([
  {
    heading: matters.emptyDescription,
    page: <NoMatters canAdd onOpenArchived={() => undefined} query="" />,
  },
  {
    heading: tasks.emptyTitle,
    page: <NoTasks hasMore={false} mineOpen query="" />,
  },
  {
    heading: search.noResultsTitle,
    page: <NoTasks hasMore={false} mineOpen query="rent" />,
  },
])("a screen reader finds the heading: $heading", async ({ heading, page }) => {
  expect((await shown(page)).headings).toEqual([heading]);
});

test("a search says nothing is missing only once every task was read", async () => {
  expect(await textOf(<NoTasks hasMore mineOpen query="rent" />)).toBe("");
});

test("matters before the first one show the page in use and how to start", async () => {
  const text = await textOf(
    <NoMatters canAdd onOpenArchived={() => undefined} query="" />,
  );
  for (const part of [
    matters.emptyDescription,
    firstUse.example,
    matters.newMatter,
    matters.archivedMatters,
  ]) {
    expect(text).toContain(part);
  }
});

test("someone who may not add a matter is not offered one", async () => {
  const text = await textOf(
    <NoMatters canAdd={false} onOpenArchived={() => undefined} query="" />,
  );
  expect(text).not.toContain(matters.newMatter);
  expect(text).toContain(matters.archivedMatters);
});

test.each([
  {
    name: "matters without a match for a search",
    page: <NoMatters canAdd onOpenArchived={() => undefined} query="rent" />,
    says: NO_MATCH,
  },
  {
    name: "tasks without an open one",
    page: <NoTasks hasMore={false} mineOpen query="" />,
    // The bar's + adds one, so the page does not offer it a second time.
    says: tasks.emptyTitle,
  },
  {
    name: "tasks without one under a filter",
    page: <NoTasks hasMore={false} mineOpen={false} query="" />,
    says: `${tasks.emptyFilteredTitle}${tasks.emptyFilteredDescription}`,
  },
  {
    name: "tasks without a match for a search",
    page: <NoTasks hasMore={false} mineOpen query="rent" />,
    says: NO_MATCH,
  },
])("$name say so", async ({ page, says }) => {
  expect(await textOf(page)).toBe(says);
});
