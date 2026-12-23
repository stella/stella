import { useRef, useState } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { ReaderAnnotationTarget } from "@/components/legal-reader/annotations/reader-annotation-target";
import type { OrganizationSettings } from "@/queries/organization-settings";

import { createWebTestEnvironment } from "../../../../tests/environment.test-fixtures";

GlobalRegistrator.register({ url: "https://app.example.test/law" });
const testEnvironment = createWebTestEnvironment({ file: import.meta.path });
testEnvironment.setEnvIfAbsent("VITE_API_URL", "https://api.example.test");
const { act, cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");
const { citationCheckSettings } =
  await import("@/__fixtures__/citation-check-settings");
const { useSelectionCopyControl } = await import("@/components/copy-control");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { organizationSettingsOptions } =
  await import("@/queries/organization-settings");
const { stellaToast } = await import("@stll/ui/toast");
const { ReaderCopyMenu } = await import("./reader-copy-menu");

const user = {
  activeOrganizationId: "org_fixture",
  email: "reader@example.test",
  id: "user_fixture",
  image: null,
  name: "Reader",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};
const settingsKey = organizationSettingsOptions({
  organizationId: user.activeOrganizationId,
  userId: user.id,
}).queryKey;

afterEach(async () => {
  // A spy a test left behind goes first, so that nothing outlives the test.
  mock.restore();
  await act(async () => cleanup());
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const DECISION = {
  type: "decision",
  id: "decision-1",
  caseNumber: "99 Xxx 112/2024",
  caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
  country: "CZE",
  court: "Vzorový soud",
  decisionDate: "2024-03-21",
  decisionType: "rozsudek",
  ecli: null,
  name: null,
  paragraphNumberByAnchorId: new Map(),
} as const satisfies ReaderAnnotationTarget;

const TODAY =
  "rozsudek Vzorového soudu ze dne 21. 3. 2024, sp. zn. 99 Xxx 112/2024";
const CAPITALIZED = `R${TODAY.slice(1)}`;

const Bar = ({ target }: { target: ReaderAnnotationTarget }) => {
  const barRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const copy = useSelectionCopyControl({
    ownsSelection: () => false,
    rootRef: barRef,
  });
  return (
    <div ref={barRef}>
      <ReaderCopyMenu
        barRef={barRef}
        copy={copy}
        doc={document}
        menuRef={menuRef}
        onOpenChange={setOpen}
        open={open}
        selected={{ cleanText: "slovo", locator: null, spans: [] }}
        target={target}
      />
    </div>
  );
};

const answerRequests = (
  answer: (init: RequestInit | undefined) => Response,
): void => {
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (_input: RequestInfo | URL, init?: RequestInit) =>
        await Promise.resolve(answer(init)),
      { preconnect: () => undefined },
    ),
  );
};

type ShowOptions = {
  /** Null for a guest, who has no settings. */
  settings: Partial<OrganizationSettings> | null;
  target?: ReaderAnnotationTarget;
};

const show = ({ settings, target = DECISION }: ShowOptions) => {
  const copied: string[] = [];
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      write: async (items: ClipboardItem[]) => {
        for (const item of items) {
          copied.push(await (await item.getType("text/plain")).text());
        }
      },
      writeText: async (text: string) => {
        copied.push(text);
      },
    },
  });
  const client = new QueryClient();
  if (settings !== null) {
    client.setQueryData(settingsKey, {
      ...citationCheckSettings("hidden"),
      ...settings,
    });
  }
  const view = render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <AuthenticatedUserProvider user={settings === null ? null : user}>
          <Bar target={target} />
        </AuthenticatedUserProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  const copyCitation = async () => {
    fireEvent.click(view.getByRole("button", { name: "Copy formats" }));
    fireEvent.click(view.getByRole("button", { name: "Citation only" }));
    await waitFor(() => expect(copied).toHaveLength(1));
    return copied.splice(0).at(0);
  };
  return { client, copied, copyCitation, view };
};

type CountryCode =
  OrganizationSettings["practiceJurisdictions"][number]["countryCode"];

const practice = (countryCode: CountryCode) => ({
  practiceJurisdictions: [{ countryCode, isPrimary: true }],
});

const styleLine = (view: ReturnType<typeof render>, name: string) =>
  view.getByRole("button", { name: `Citation style: ${name}` });

test("a decision keeps today's text for a guest and until somebody picks", async () => {
  const guest = show({ settings: null });
  expect(await guest.copyCitation()).toBe(`${TODAY}.`);
  fireEvent.click(guest.view.getByRole("button", { name: "Copy formats" }));
  expect(
    guest.view.queryByRole("button", { name: /Citation style/u }),
  ).toBeNull();
  await act(async () => cleanup());

  for (const { code, name } of [
    { code: "CZ", name: "Czech style (ISO 690)" },
    { code: "DE", name: "National style" },
  ] as const) {
    const { copyCitation, view } = show({ settings: practice(code) });
    expect(await copyCitation()).toBe(`${TODAY}.`);
    fireEvent.click(view.getByRole("button", { name: "Copy formats" }));
    expect(styleLine(view, name)).toBeTruthy();
    await act(async () => cleanup());
  }
});

test("a pick governs the copy at once, and the national form undoes it", async () => {
  const asked: unknown[] = [];
  answerRequests((init) => {
    const body: unknown =
      typeof init?.body === "string" ? JSON.parse(init.body) : null;
    asked.push(body);
    return Response.json(body);
  });
  const { copyCitation, view } = show({ settings: practice("DE") });

  fireEvent.click(view.getByRole("button", { name: "Copy formats" }));
  fireEvent.click(styleLine(view, "National style"));
  fireEvent.click(view.getByRole("button", { name: "British style (OSCOLA)" }));
  await waitFor(() =>
    expect(styleLine(view, "British style (OSCOLA)")).toBeTruthy(),
  );
  await waitFor(() => expect(asked).toEqual([{ style: "oscola" }]));
  fireEvent.click(view.getByRole("button", { name: "Copy formats" }));
  expect(await copyCitation()).toBe(`${CAPITALIZED}.`);

  fireEvent.click(view.getByRole("button", { name: "Copy formats" }));
  fireEvent.click(styleLine(view, "British style (OSCOLA)"));
  fireEvent.click(view.getByRole("button", { name: "National style" }));
  await waitFor(() =>
    expect(asked).toEqual([{ style: "oscola" }, { style: null }]),
  );
  await waitFor(() => expect(styleLine(view, "National style")).toBeTruthy());
  fireEvent.click(view.getByRole("button", { name: "Copy formats" }));
  expect(await copyCitation()).toBe(`${TODAY}.`);
});

test("no style is named where every one writes the same", async () => {
  const { copyCitation, view } = show({
    settings: practice("GB"),
    target: { ...DECISION, decisionType: null },
  });
  fireEvent.click(view.getByRole("button", { name: "Copy formats" }));
  expect(view.queryByRole("button", { name: /Citation style/u })).toBeNull();
  fireEvent.click(view.getByRole("button", { name: "Copy formats" }));
  expect(await copyCitation()).toBe(
    `${TODAY.replace("rozsudek", "rozhodnutí")}.`,
  );
});

test("a pick that cannot be stored is reported and withdrawn", async () => {
  answerRequests((init) =>
    init?.method === "POST"
      ? Response.json({ message: "refused" }, { status: 500 })
      : Response.json({
          ...citationCheckSettings("hidden"),
          ...practice("DE"),
        }),
  );
  const toast = spyOn(stellaToast, "add").mockReturnValue("error-toast");
  const { view } = show({ settings: practice("DE") });
  fireEvent.click(view.getByRole("button", { name: "Copy formats" }));
  fireEvent.click(styleLine(view, "National style"));
  fireEvent.click(view.getByRole("button", { name: "British style (OSCOLA)" }));
  await waitFor(() => expect(toast).toHaveBeenCalled());
  await waitFor(() => expect(styleLine(view, "National style")).toBeTruthy());
});
